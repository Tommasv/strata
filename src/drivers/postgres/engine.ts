import type { ConnectionConfig } from '../../config.js'
import { newSalt } from '../anonymize.js'
import type { Engine } from '../engine.js'
import { planAlter, planCreateTable, runAlter } from './alter.js'
import { postgresMaintenance, runMaintenance } from './maintenance.js'
import { listObjects, planChange, postgresObjectKinds, runObjectPlan } from './objects.js'
import { applyRules, sampleColumns } from './anonymize.js'
import { countRows, readRows, referencingRows, valueCounts, valueRange } from './browse.js'
import { createPgClient, type PgClient } from './client.js'
import { diffRows, diffSchemas } from './diff.js'
import { createDatabase, changeRows, dropDatabase, dropDatabaseSql, listCollations, planTables, previewRowChanges,
    runTablePlan } from './drop.js'
import { advise, dropIndex, tryIndex } from './explain.js'
import { catalog, databaseExists, describeTable, listColumns, listDatabases, listTables, relations }
    from './introspect.js'
import { applyMutation, changeFilteredRows, insertRows, previewFilteredChange, previewMutation } from './mutate.js'
import { createPostgresLive } from './live.js'
import { createPostgresSlowLog } from './slow.js'
import { serverOverview } from './overview.js'
import { killProcess, listProcesses } from './processes.js'
import { changeUser, listUsers } from './users.js'
import { serverStatus, serverVariables } from './server.js'
import { runPostgresBatch } from './query.js'
import { searchDatabase } from './search.js'
import { literal, quote } from './sql.js'
import { createStates } from './states.js'
import { dumpDatabase, exportRows, importCsv, importSql } from './transfer.js'
import { previewReplace, runReplace } from './replace.js'

export type PostgresEngine = Engine & {
    kind: 'postgres'
    client: PgClient
}

export const createPostgresEngine = (config: ConnectionConfig): PostgresEngine => {
    const client = createPgClient(config)
    const states = createStates(client)
    const live = createPostgresLive(client)
    const slowLog = createPostgresSlowLog(client)

    return {
        kind: 'postgres',
        label: 'PostgreSQL',
        config,
        client,
        features: {
            schemas: true,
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
        createDatabase: (name, collation) => createDatabase(client, name, collation ?? ''),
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
        previewMutation: (_database, structure, mutation) => previewMutation(structure, mutation),
        applyMutation: (database, structure, mutation) => applyMutation(client, database, structure, mutation),
        insertRows: (database, structure, columns, rows, ignore) =>
            insertRows(client, database, structure, columns, rows, ignore),
        previewRowChanges: (_database, structure, keys, values) => previewRowChanges(structure, keys, values),
        changeRows: (database, structure, keys, values) => changeRows(client, database, structure, keys, values),
        previewFilteredChange: (_database, structure, filters, values) => previewFilteredChange(structure, filters,
            values),
        changeFilteredRows: (database, structure, filters, values, expected) => changeFilteredRows(client, database,
            structure, filters, values, expected),
        planTables: (database, names, action, ignoreForeignKeys) => planTables(client, database, names, action,
            ignoreForeignKeys),
        runTablePlan: (database, plan) => runTablePlan(client, database, plan),
        planAlter: (database, structure, change) => planAlter(client, database, structure, change),
        runAlter: (database, plan) => runAlter(client, database, plan),
        planCreateTable: async (_database, request) => planCreateTable(request),
        objectKinds: postgresObjectKinds,
        maintenanceActions: postgresMaintenance,
        runMaintenance: (database, structure, action) => runMaintenance(client, database, structure, action),
        storageEngines: async () => [],
        listObjects: (database) => listObjects(client, database),
        planObjectChange: (_database, objects, change) => planChange(client, objects, change),
        runObjectPlan: (database, plan) => runObjectPlan(client, database, plan),
        diffSchemas: (from, to) => diffSchemas(client, from, to),
        diffRows: (saved, current, table, limit) => diffRows(client, saved, current, table, limit),
        dropDatabaseSql,
        dropDatabase: (database) => dropDatabase(client, database),
        searchDatabase: (database, term, exact, timeout) => searchDatabase(client, database, term, exact, timeout),
        previewReplace: (database, request, timeout) => previewReplace(client, database, request, timeout),
        runReplace: (database, request, timeout) => runReplace(client, database, request, timeout),
        runBatch: (request, timeout, rowLimit) => runPostgresBatch(client, request, timeout, rowLimit),
        insertStatement: (table, columns, values) => `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')})`
            + ` VALUES (${values.map(literal).join(', ')});`,
        exportRows: (database, structure, filters, rowFormat) => exportRows(client, database, structure, filters,
            rowFormat),
        importCsv: (database, structure, input) => importCsv(client, database, structure, input),
        importSql: (database, input, onProgress) => importSql(client, database, input, onProgress),
        dumpDatabase: (database, compression, options) => dumpDatabase(client, database, compression, options),
        advise: (request, timeout, threshold) => advise(client, request, timeout, threshold),
        tryIndex: (database, indexSql) => tryIndex(client, database, indexSql),
        dropIndex: (database, table, indexName) => dropIndex(client, database, table, indexName),
        anonymize: async (database, rules) => applyRules(client, database, rules,
            await listColumns(client, database), newSalt(), () => undefined),
        sampleColumns: (database, tables) => sampleColumns(client, database, tables),
        catalog: () => catalog(client),
        serverOverview: async () => serverOverview(client, await states.list()),
        serverVariables: () => serverVariables(client),
        serverStatus: () => serverStatus(client),
        processes: () => listProcesses(client),
        killProcess: (id, connection) => killProcess(client, id, connection),
        users: () => listUsers(client),
        changeUser: (change, run) => changeUser(client, change, run),
        states,
        live,
        slowLog,
        close: async () => {
            await live.stop()
            await slowLog.stop()
            await client.close()
        },
    }
}
