import { format, type SqlValue } from 'mysql2'
import type { ConnectionConfig } from '../../config.js'
import { quoteIdentifier } from '../../sql.js'
import type { Engine, StateDriver, StateSummary } from '../engine.js'
import { InvalidRequestError } from '../errors.js'
import { buildAlter, buildCreateTable } from './alter.js'
import { mariadbMaintenance, runMaintenance, storageEngines } from './maintenance.js'
import { listObjects, mariadbObjectKinds, planChange, runObjectPlan } from './objects.js'
import { newSalt, type AnonymizeResult } from '../anonymize.js'
import { applyRules, sampleColumns } from './anonymize.js'
import { importAnonymized } from './anonymizedImport.js'
import { countRows, readRows, referencingRows, valueCounts, valueRange } from './browse.js'
import { killProcess, listProcesses } from './processes.js'
import { changeUser, listUsers } from './users.js'
import { createClient, select, useDatabase, withConnection, type Client } from './client.js'
import { duplicateDatabase, renameDatabase, retargetSnapshots } from './copy.js'
import { createDatabase, listCollations } from './databases.js'
import { changeRows, dropDatabase, dropDatabaseSql, planTables, previewRowChanges, runTablePlan } from './drop.js'
import { advise } from './explain.js'
import { databaseExists, describeTable, listColumns, listDatabases, listTables, relations } from './introspect.js'
import { createMariadbLive } from './live.js'
import { createMariadbSlowLog } from './slow.js'
import { applyMutation, changeFilteredRows, insertRows, previewFilteredChange, previewMutation } from './mutate.js'
import { diffRows } from './row-diff.js'
import { diffSchemas } from './schema-diff.js'
import { catalog, serverOverview } from './overview.js'
import { serverStatus, serverVariables } from './server.js'
import { runBatch } from './query.js'
import { searchDatabase } from './search.js'
import {
    compareSnapshot,
    discardSave,
    dropSnapshot,
    listSnapshots,
    prepareReadyCopy,
    readMeta,
    restoreSnapshot,
    rollbackRestore,
    saveSnapshot,
    withSnapshotConnection,
    type RestoreDetail,
    type Snapshot,
} from './snapshots.js'
import { dumpDatabase, exportRows, importCsv, importSql } from './transfer.js'
import { previewReplace, runReplace } from './replace.js'

export type MariadbEngine = Engine & {
    kind: 'mariadb'
    client: Client
}

const alterIndexPattern = /^ALTER TABLE `((?:[^`]|``)+)` ADD INDEX `((?:[^`]|``)+)` \([^;]+\);?$/

const createStates = (client: Client): StateDriver => ({
    list: () => listSnapshots(client),
    databaseSize: async (database) => {
        const [size] = await select<{
            size: string | null
        }>(client, `
            SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS size FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?
        `, [database])

        return Number(size.size ?? 0)
    },
    save: (request, task) => withSnapshotConnection(client, async (connection) => {
        await saveSnapshot(connection, request, task.journal, task.progress, task.isCancelled)
    }),
    undoSave: (storage) => withSnapshotConnection(client, async (connection) => {
        const meta = await readMeta(connection, storage)

        if (meta === null || ! meta.complete) {
            await discardSave(connection, storage)
        }
    }),
    restore: (request, task) => withSnapshotConnection(client, async (connection) => {
        await restoreSnapshot(client, connection, {
            ...request,
            snapshot: request.snapshot as Snapshot,
        }, task.journal, task.progress, task.isCancelled)
    }),
    prepare: (snapshot, isCancelled) => withSnapshotConnection(client, (connection) =>
        prepareReadyCopy(connection, snapshot as Snapshot, isCancelled)),
    undoRestore: (database, detail) => withSnapshotConnection(client, (connection) =>
        rollbackRestore(connection, database, detail as RestoreDetail)),
    drop: (snapshot) => withSnapshotConnection(client, (connection) => dropSnapshot(connection, snapshot as Snapshot)),
    compare: (snapshot: StateSummary, against: StateSummary | null) => compareSnapshot(client,
        snapshot as Snapshot, against as Snapshot | null),
    sessions: async (database) => {
        const rows = await select<{
            ID: string
            USER: string
            HOST: string
            COMMAND: string
            TIME: number
            STATE: string | null
        }>(client, `
            SELECT ID, USER, HOST, COMMAND, TIME, STATE FROM information_schema.PROCESSLIST
            WHERE DB = ? AND ID <> CONNECTION_ID()
        `, [database])

        return rows.filter((row) => ! client.threadIds.has(Number(row.ID))).map((row) => ({
            id: Number(row.ID),
            user: row.USER,
            host: row.HOST,
            command: row.COMMAND,
            time: Number(row.TIME),
            state: row.STATE,
        }))
    },
    duplicate: (source, target, rules, task) => withSnapshotConnection(client, async (connection) => {
        let result: AnonymizeResult | null = null
        await duplicateDatabase(connection, {
            source,
            target,
            transform: rules === null
                ? undefined
                : async (inner) => {
                    result = await applyRules(inner, target, rules, await listColumns(client, source), newSalt(),
                        (table, done, total) => task.progress('anonymizing', table, done, total))
                },
        }, task.journal, task.progress, task.isCancelled)

        return result
    }),
    undoDuplicate: (target) => withSnapshotConnection(client, (connection) => discardSave(connection, target)),
    rename: async (source, target) => {
        const storages = (await listSnapshots(client)).map((item) => item.storageDatabase)
        await withSnapshotConnection(client, async (connection) => {
            await renameDatabase(connection, source, target)
            await retargetSnapshots(connection, storages, source, target)
        })
    },
})

export const createMariadbEngine = (config: ConnectionConfig): MariadbEngine => {
    const client = createClient(config)
    const live = createMariadbLive(client)
    const slowLog = createMariadbSlowLog(client)

    return {
        kind: 'mariadb',
        label: 'MariaDB',
        config,
        client,
        features: {
            schemas: false,
            collations: true,
            structureEditing: true,
            liveQueries: true,
            schemaCompare: true,
            rowCompare: true,
            duplicate: true,
            rename: true,
            anonymize: true,
            ignoreForeignKeys: true,
            slowQueries: true,
            processes: true,
            users: true,
        },
        listDatabases: () => listDatabases(client),
        databaseExists: (database) => databaseExists(client, database),
        listCollations: () => listCollations(client),
        createDatabase: (name, collation) => createDatabase(client, name, collation ?? 'utf8mb4_unicode_ci'),
        listTables: (database) => listTables(client, database),
        listColumns: (database) => listColumns(client, database),
        describeTable: (database, table) => describeTable(client, database, table),
        relations: (database) => relations(client, database),
        readRows: (database, structure, request, timeout) => readRows(client, database, structure, request, timeout),
        countRows: (database, structure, filters, timeout) => countRows(client, database, structure, filters,
            timeout),
        valueCounts: (database, structure, column, filters, timeout) => valueCounts(client, database, structure,
            column, filters, timeout),
        valueRange: (database, structure, column, filters, timeout) => valueRange(client, database, structure,
            column, filters, timeout),
        referencingRows: (database, structure, row, timeout) => referencingRows(client, database, structure, row,
            timeout),
        previewMutation: (database, structure, mutation) => previewMutation(database, structure, mutation),
        applyMutation: (database, structure, mutation) => applyMutation(client, database, structure, mutation),
        insertRows: (database, structure, columns, rows, ignore) =>
            insertRows(client, database, structure, columns, rows, ignore),
        previewRowChanges: (database, structure, keys, values) => previewRowChanges(database, structure, keys, values),
        changeRows: (database, structure, keys, values) => changeRows(client, database, structure, keys, values),
        previewFilteredChange: (database, structure, filters, values) => previewFilteredChange(database, structure,
            filters, values),
        changeFilteredRows: (database, structure, filters, values, expected) => changeFilteredRows(client, database,
            structure, filters, values, expected),
        planTables: (database, names, action, ignoreForeignKeys) => planTables(client, database, names, action,
            ignoreForeignKeys),
        runTablePlan: (_database, plan) => runTablePlan(client, plan),
        planAlter: async (database, structure, change) => buildAlter(database, structure, change),
        runAlter: async (_database, plan) => {
            for (const statement of plan.statements) {
                await client.pool.query(statement)
            }
        },
        planCreateTable: async (database, request) => buildCreateTable(database, request),
        objectKinds: mariadbObjectKinds,
        maintenanceActions: mariadbMaintenance,
        runMaintenance: (database, structure, action) => runMaintenance(client, database, structure, action),
        storageEngines: () => storageEngines(client),
        listObjects: (database) => listObjects(client, database),
        planObjectChange: async (database, objects, change) => planChange(database, objects, change),
        runObjectPlan: (database, plan) => runObjectPlan(client, database, plan),
        diffSchemas: (from, to) => diffSchemas(client, from, to),
        diffRows: (saved, current, table, limit) => diffRows(client, saved, current, table, limit),
        dropDatabaseSql,
        dropDatabase: (database) => dropDatabase(client, database),
        searchDatabase: (database, term, exact, timeout) => searchDatabase(client, database, term, exact, timeout),
        previewReplace: (database, request, timeout) => previewReplace(client, database, request, timeout),
        runReplace: (database, request, timeout) => runReplace(client, database, request, timeout),
        runBatch: (request, timeout, rowLimit) => runBatch(client, request, timeout, rowLimit),
        insertStatement: (table, columns, values) => format(
            `INSERT INTO ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(', ')}) VALUES (?);`,
            [values as SqlValue[]],
        ),
        exportRows: (database, structure, filters, rowFormat) => exportRows(client, database, structure, filters,
            rowFormat),
        importCsv: (database, structure, input) => importCsv(client, database, structure, input),
        importSql: (database, input, onProgress) => importSql(client, database, input, onProgress, true),
        dumpDatabase: (database, compression, options) => dumpDatabase(client, database, compression, options),
        advise: (request, timeout, threshold) => advise(client, request, timeout, threshold),
        tryIndex: async (database, indexSql) => {
            const match = alterIndexPattern.exec(indexSql.trim())

            if (match === null) {
                throw new InvalidRequestError('Only an index suggested by the advisor can be tried')
            }

            await withConnection(client, async (connection) => {
                await useDatabase(connection, database)
                await connection.query(indexSql)
            })

            return {
                table: match[1].replaceAll('``', '`'),
                indexName: match[2].replaceAll('``', '`'),
            }
        },
        dropIndex: async (database, table, indexName) => {
            await withConnection(client, async (connection) => {
                await useDatabase(connection, database)
                await connection.query(`ALTER TABLE ${quoteIdentifier(table)} DROP INDEX ${quoteIdentifier(indexName)}`)
            })
        },
        anonymize: async (database, rules) => {
            const columns = await listColumns(client, database)

            return withConnection(client, (connection) => applyRules(connection, database, rules, columns, newSalt(),
                () => undefined))
        },
        sampleColumns: (database, tables) => withConnection(client, (connection) =>
            sampleColumns(connection, database, tables)),
        importAnonymized: (database, input, onProgress, resolve) => importAnonymized(client, database, input,
            onProgress, resolve),
        catalog: () => catalog(client),
        serverOverview: () => serverOverview(client),
        serverVariables: () => serverVariables(client),
        serverStatus: () => serverStatus(client),
        processes: () => listProcesses(client),
        killProcess: (id, connection) => killProcess(client, id, connection),
        users: () => listUsers(client),
        changeUser: (change, run) => changeUser(client, change, run),
        states: createStates(client),
        live,
        slowLog,
        close: async () => {
            await live.stop().catch(() => undefined)
            await slowLog.stop().catch(() => undefined)
            await client.pool.end()
        },
    }
}
