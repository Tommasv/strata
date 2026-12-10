import { statSync } from 'node:fs'
import { openDatabase } from '../../sqliteBinding.js'
import type { ConnectionConfig } from '../../config.js'
import type { Engine, StateSummary } from '../engine.js'
import { InvalidRequestError } from '../errors.js'
import type { ServerOverview, ServerVariable } from '../types.js'
import { countRows, readRows, referencingRows, searchDatabase, valueCounts, valueRange } from './browse.js'
import { createSqliteClient, fileSize, type SqliteClient } from './client.js'
import { diffRows, diffSchemas } from './diff.js'
import { advise } from './explain.js'
import { catalog, databaseExists, describeTable, listColumns, listDatabases, listTables, relations }
    from './introspect.js'
import {
    applyMutation,
    changeFilteredRows,
    changeRows,
    insertRows,
    previewFilteredChange,
    previewMutation,
    previewRowChanges,
} from './mutate.js'
import { runSqliteBatch } from './query.js'
import { literal, quote } from './sql.js'
import { runMaintenance, sqliteMaintenance } from './maintenance.js'
import { listObjects, planChange, runObjectPlan, sqliteObjectKinds } from './objects.js'
import { createStates } from './states.js'
import {
    createDatabase,
    dropDatabase,
    dropDatabaseSql,
    dropIndex,
    planAlter,
    planCreateTable,
    planTables,
    runStatements,
    tryIndex,
} from './tables.js'
import { dumpDatabase, exportRows, importCsv, importSql } from './transfer.js'
import { previewReplace, runReplace } from './replace.js'

export type SqliteEngine = Engine & {
    kind: 'sqlite'
    client: SqliteClient
}

const started = Date.now()

const sqliteVersion = (): string => {
    const memory = openDatabase(':memory:')

    try {
        return String(memory.prepare('SELECT sqlite_version()').pluck().get())
    } finally {
        memory.close()
    }
}

const serverVariables = (): ServerVariable[] => {
    const memory = openDatabase(':memory:')

    try {
        const options = memory.prepare('PRAGMA compile_options').pluck().all() as string[]

        return [
            {
                name: 'sqlite_version',
                value: String(memory.prepare('SELECT sqlite_version()').pluck().get()),
                category: 'Library',
                description: 'Version of the SQLite library',
                source: null,
                defaultValue: null,
                changed: null,
            },
            ...options.map((option) => {
                const [name, ...value] = option.split('=')

                return {
                    name: name.toLowerCase(),
                    value: value.length > 0 ? value.join('=') : 'ON',
                    category: 'Compile options',
                    description: null,
                    source: null,
                    defaultValue: null,
                    changed: null,
                }
            }),
        ]
    } finally {
        memory.close()
    }
}

const serverOverview = (client: SqliteClient, states: StateSummary[]): ServerOverview => {
    const files = client.files()

    return {
        version: sqliteVersion(),
        uptimeSeconds: Math.round((Date.now() - started) / 1000),
        databases: [...files.entries()].map(([name, path]) => {
            const own = states.filter((state) => state.sourceDatabase === name)

            return {
                name,
                sizeBytes: fileSize(path),
                lastChange: statSync(path).mtime.toISOString(),
                states: own.length,
                stateBytes: own.reduce((sum, state) => sum + state.sizeBytes, 0),
            }
        }).sort((a, b) => b.sizeBytes - a.sizeBytes),
        stateBytes: states.reduce((sum, state) => sum + state.sizeBytes, 0),
        orphanStates: states.filter((state) => ! files.has(state.sourceDatabase)).map((state) => ({
            id: state.id,
            name: state.name,
            sourceDatabase: state.sourceDatabase,
            sizeBytes: state.sizeBytes,
        })),
    }
}

const unavailable = (what: string) => async (): Promise<never> => {
    throw new InvalidRequestError(`${what} is not available for SQLite`)
}

export const createSqliteEngine = (config: ConnectionConfig, dataDir: string): SqliteEngine => {
    const client = createSqliteClient(config, dataDir)
    const states = createStates(client)

    return {
        kind: 'sqlite',
        label: 'SQLite',
        config,
        client,
        features: {
            schemas: false,
            collations: false,
            structureEditing: true,
            liveQueries: false,
            schemaCompare: true,
            rowCompare: true,
            duplicate: true,
            rename: true,
            anonymize: false,
            ignoreForeignKeys: true,
            slowQueries: false,
            processes: false,
            users: false,
        },
        listDatabases: async () => listDatabases(client),
        databaseExists: async (database) => databaseExists(client, database),
        listCollations: async () => [],
        createDatabase: async (name) => createDatabase(client, name),
        listTables: async (database) => listTables(client, database),
        listColumns: async (database) => listColumns(client, database),
        describeTable: async (database, table) => describeTable(client, database, table),
        relations: async (database) => relations(client, database),
        readRows: async (database, structure, request) => readRows(client, database, structure, request),
        countRows: async (database, structure, filters) => countRows(client, database, structure, filters),
        valueCounts: async (database, structure, column, filters) => valueCounts(client, database, structure, column,
            filters),
        valueRange: async (database, structure, column, filters) => valueRange(client, database, structure, column,
            filters),
        referencingRows: async (database, structure, row) => referencingRows(client, database, structure, row),
        previewMutation: (_database, structure, mutation) => previewMutation(structure, mutation),
        applyMutation: async (database, structure, mutation) => applyMutation(client, database, structure, mutation),
        insertRows: async (database, structure, columns, rows, ignore) =>
            insertRows(client, database, structure, columns, rows, ignore),
        previewRowChanges: (_database, structure, keys, values) => previewRowChanges(structure, keys, values),
        changeRows: async (database, structure, keys, values) => changeRows(client, database, structure, keys,
            values),
        previewFilteredChange: (_database, structure, filters, values) => previewFilteredChange(structure, filters,
            values),
        changeFilteredRows: async (database, structure, filters, values, expected) => changeFilteredRows(client,
            database, structure, filters, values, expected),
        planTables: async (database, names, action, ignoreForeignKeys) => planTables(client, database, names,
            action, ignoreForeignKeys),
        runTablePlan: async (database, plan) => runStatements(client, database, plan.statements),
        planAlter: async (database, structure, change) => planAlter(client, database, structure, change),
        runAlter: async (database, plan) => runStatements(client, database, plan.statements),
        planCreateTable: async (_database, request) => planCreateTable(request),
        objectKinds: sqliteObjectKinds,
        maintenanceActions: sqliteMaintenance,
        runMaintenance: async (database, structure, action) => runMaintenance(client, database, structure, action),
        storageEngines: async () => [],
        listObjects: async (database) => listObjects(client, database),
        planObjectChange: async (_database, objects, change) => planChange(objects, change),
        runObjectPlan: async (database, plan) => runObjectPlan(client, database, plan),
        diffSchemas: async (from, to) => diffSchemas(client, from, to),
        diffRows: async (saved, current, table, limit) => diffRows(client, saved, current, table, limit),
        dropDatabaseSql,
        dropDatabase: async (database) => dropDatabase(client, database),
        searchDatabase: async (database, term, exact) => searchDatabase(client, database, term, exact),
        previewReplace: async (database, request) => previewReplace(client, database, request),
        runReplace: async (database, request) => runReplace(client, database, request),
        runBatch: async (request, _timeout, rowLimit) => runSqliteBatch(client, request, rowLimit),
        insertStatement: (table, columns, values) => `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')})`
            + ` VALUES (${values.map(literal).join(', ')});`,
        exportRows: (database, structure, filters, rowFormat) => exportRows(client, database, structure, filters,
            rowFormat),
        importCsv: (database, structure, input) => importCsv(client, database, structure, input),
        importSql: (database, input, onProgress) => importSql(client, database, input, onProgress),
        dumpDatabase: (database, compression, options) => dumpDatabase(client, database, compression, options),
        advise: async (request, _timeout, threshold) => advise(client, request, threshold),
        tryIndex: async (database, indexSql) => tryIndex(client, database, indexSql),
        dropIndex: async (database, table, indexName) => dropIndex(client, database, table, indexName),
        anonymize: unavailable('Anonymizing'),
        sampleColumns: unavailable('Anonymizing'),
        catalog: async () => catalog(client),
        serverOverview: async () => serverOverview(client, await states.list()),
        serverVariables: async () => serverVariables(),
        serverStatus: async () => ({
            metrics: [],
            values: [],
        }),
        processes: async () => [],
        killProcess: unavailable('Stopping queries'),
        users: async () => [],
        changeUser: unavailable('Database users'),
        states,
        slowLog: {
            startNotice: null,
            start: unavailable('Recording slow queries'),
            stop: async () => undefined,
            status: async () => ({
                available: false,
                recording: false,
                canRecord: false,
                stopsAt: null,
                finishedAt: null,
                thresholdMs: null,
                total: 0,
                groups: [],
                description: 'SQLite has no server log.',
                notice: null,
            }),
        },
        live: {
            startNotice: 'SQLite has no server to watch.',
            start: unavailable('Watching live queries'),
            stop: async () => undefined,
            status: async () => ({
                active: false,
                startedAt: null,
                stopsAt: null,
                queries: [],
                groups: [],
                truncated: false,
                exact: false,
                description: 'SQLite has no server to watch.',
            }),
        },
        close: async () => client.close(),
    }
}
