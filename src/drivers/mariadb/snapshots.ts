import { randomBytes } from 'node:crypto'
import type { PoolConnection } from 'mysql2/promise'
import { metaTable, snapshotPrefix } from '../../access.js'
import { qualified, quoteIdentifier } from '../../sql.js'
import { select, type Client } from './client.js'

export type DefinitionKind = 'view' | 'procedure' | 'function' | 'trigger' | 'event'

export type Definition = {
    kind: DefinitionKind
    name: string
    sql: string
    sqlMode: string | null
}

export type SnapshotTable = {
    name: string
    createSql: string
    columns: string[]
}

export type SnapshotMeta = {
    version: 1
    id: string
    name: string
    note: string
    kind: 'manual' | 'auto' | 'branch'
    sourceDatabase: string
    createdAt: string
    complete: boolean
    charset: string
    collation: string
    tables: SnapshotTable[]
    definitions: Definition[]
}

export type Snapshot = SnapshotMeta & {
    storageDatabase: string
    sizeBytes: number
    instant: boolean
}

export type SchemaState = {
    charset: string
    collation: string
    tables: SnapshotTable[]
    definitions: Definition[]
}

export type Journal = (step: string, detail: Record<string, unknown>) => void

export type Progress = (step: string, table: string | null, done: number, total: number) => void

export class SnapshotError extends Error {
    readonly statusCode = 409
}

export class CancelledError extends Error {
    constructor() {
        super('The operation was cancelled')
    }
}

export const newSnapshotId = (): string => randomBytes(6).toString('hex')

export const storageDatabaseFor = (id: string): string => `${snapshotPrefix}${id}`

const readyPrefix = `${snapshotPrefix}ready_`

export const readyDatabaseFor = (id: string): string => `${readyPrefix}${id}`

const definitionOrder: DefinitionKind[] = ['view', 'procedure', 'function', 'trigger', 'event']

export const showCreate = async (
    connection: PoolConnection,
    kind: DefinitionKind,
    database: string,
    name: string,
): Promise<Definition> => {
    const keyword = kind.toUpperCase()
    const [row] = await select<Record<string, string | null>>(
        connection,
        `SHOW CREATE ${keyword} ${qualified(database, name)}`,
    )
    const sql = kind === 'trigger'
        ? row['SQL Original Statement']
        : row[`Create ${keyword.charAt(0)}${keyword.slice(1).toLowerCase()}`]

    if (sql === null || sql === undefined) {
        throw new SnapshotError(`Cannot read the definition of ${kind} ${name}; check the SHOW VIEW privilege`)
    }

    return {
        kind,
        name,
        sql,
        sqlMode: row.sql_mode ?? null,
    }
}

export const readState = async (connection: PoolConnection, database: string): Promise<SchemaState> => {
    const [schema] = await select<{
        charset: string
        collation: string
    }>(connection, `
        SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
        FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?
    `, [database])

    if (schema === undefined) {
        throw new SnapshotError(`Database ${database} does not exist`)
    }

    const tableRows = await select<{
        name: string
        type: string
    }>(connection, `
        SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME
    `, [database])
    const sequences = tableRows.filter((row) => row.type === 'SEQUENCE').map((row) => row.name)

    if (sequences.length > 0) {
        throw new SnapshotError(`Sequences are not supported by saved states yet: ${sequences.join(', ')}`)
    }

    if (tableRows.some((row) => row.name === metaTable)) {
        throw new SnapshotError(`Database ${database} contains a table named ${metaTable}`)
    }

    const columnRows = await select<{
        table: string
        name: string
    }>(connection, `
        SELECT TABLE_NAME AS \`table\`, COLUMN_NAME AS name FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND IS_GENERATED = 'NEVER' ORDER BY TABLE_NAME, ORDINAL_POSITION
    `, [database])
    const tables: SnapshotTable[] = []

    for (const row of tableRows.filter((item) => item.type === 'BASE TABLE')) {
        const [create] = await select<Record<string, string>>(
            connection,
            `SHOW CREATE TABLE ${qualified(database, row.name)}`,
        )
        tables.push({
            name: row.name,
            createSql: create['Create Table'],
            columns: columnRows.filter((column) => column.table === row.name).map((column) => column.name),
        })
    }

    const names = await select<{
        kind: DefinitionKind
        name: string
    }>(connection, `
        SELECT 'view' AS kind, TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?
        UNION ALL
        SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME FROM information_schema.ROUTINES
            WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')
        UNION ALL
        SELECT 'trigger', TRIGGER_NAME FROM (
            SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_ORDER FROM information_schema.TRIGGERS
            WHERE TRIGGER_SCHEMA = ? ORDER BY EVENT_OBJECT_TABLE, ACTION_ORDER LIMIT 18446744073709551615
        ) AS ordered_triggers
        UNION ALL
        SELECT 'event', EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?
    `, [database, database, database, database])
    const definitions: Definition[] = []

    for (const kind of definitionOrder) {
        for (const item of names.filter((entry) => entry.kind === kind)) {
            definitions.push(await showCreate(connection, kind, database, item.name))
        }
    }

    return {
        charset: schema.charset,
        collation: schema.collation,
        tables,
        definitions,
    }
}

const sessionSetup = [
    'SET SESSION foreign_key_checks = 0',
    'SET SESSION unique_checks = 0',
    'SET SESSION sql_mode = \'NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION\'',
    'SET SESSION max_statement_time = 0',
    'SET SESSION lock_wait_timeout = 30',
]

export const withSnapshotConnection = async <T>(
    client: Client,
    work: (connection: PoolConnection) => Promise<T>,
): Promise<T> => {
    const connection = await client.pool.getConnection()

    try {
        for (const statement of sessionSetup) {
            await connection.query(statement)
        }

        return await work(connection)
    } finally {
        connection.destroy()
    }
}

export const writeMeta = async (connection: PoolConnection, storage: string, meta: SnapshotMeta): Promise<void> => {
    await connection.query(
        `REPLACE INTO ${qualified(storage, metaTable)} (name, value) VALUES ('meta', ?)`,
        [JSON.stringify(meta)],
    )
}

const createStorage = async (connection: PoolConnection, storage: string, meta: SnapshotMeta): Promise<void> => {
    await connection.query(
        `CREATE DATABASE ${quoteIdentifier(storage)} CHARACTER SET ${meta.charset} COLLATE ${meta.collation}`,
    )
    await connection.query(`
        CREATE TABLE ${qualified(storage, metaTable)} (name VARCHAR(64) PRIMARY KEY, value LONGTEXT NOT NULL)
        ENGINE = InnoDB
    `)
    await writeMeta(connection, storage, meta)
}

export const createTable = async (
    connection: PoolConnection,
    database: string,
    table: SnapshotTable,
): Promise<void> => {
    await connection.query(`USE ${quoteIdentifier(database)}`)
    await connection.query(table.createSql)
}

export const copyRows = async (
    connection: PoolConnection,
    from: string,
    to: string,
    table: SnapshotTable,
): Promise<void> => {
    const columns = table.columns.map(quoteIdentifier).join(', ')
    await connection.query(
        `INSERT INTO ${qualified(to, table.name)} (${columns}) SELECT ${columns} FROM ${qualified(from, table.name)}`,
    )
}

export const dropDefinition = async (
    connection: PoolConnection,
    database: string,
    definition: Definition,
): Promise<void> => {
    await connection.query(`DROP ${definition.kind.toUpperCase()} IF EXISTS ${qualified(database, definition.name)}`)
}

export const createDefinitions = async (
    connection: PoolConnection,
    database: string,
    definitions: Definition[],
): Promise<void> => {
    await connection.query(`USE ${quoteIdentifier(database)}`)
    let pending = definitions
    let lastError: Error | null = null

    while (pending.length > 0) {
        const failed: Definition[] = []

        for (const definition of pending) {
            try {
                if (definition.sqlMode !== null) {
                    await connection.query('SET SESSION sql_mode = ?', [definition.sqlMode])
                }

                await connection.query(definition.sql)
            } catch (error) {
                lastError = error as Error
                failed.push(definition)
            } finally {
                await connection.query(sessionSetup[2])
            }
        }

        if (failed.length === pending.length) {
            throw new SnapshotError(`Cannot recreate ${failed.map((item) => `${item.kind} ${item.name}`).join(', ')}: `
                + `${lastError?.message ?? 'unknown error'}`)
        }

        pending = failed
    }
}

export const readMeta = async (client: Client | PoolConnection, storage: string): Promise<SnapshotMeta | null> => {
    try {
        const rows = await select<{
            value: string
        }>(
            client,
            `SELECT value FROM ${qualified(storage, metaTable)} WHERE name = 'meta'`,
        )

        return rows.length === 0 ? null : JSON.parse(rows[0].value) as SnapshotMeta
    } catch {
        return null
    }
}

const readyCopyOf = async (client: Client | PoolConnection, ready: string): Promise<string | null> => {
    try {
        const rows = await select<{
            value: string
        }>(client, `SELECT value FROM ${qualified(ready, metaTable)} WHERE name = 'ready'`)

        return rows.length === 0 ? null : rows[0].value
    } catch {
        return null
    }
}

export const dropReadyCopy = async (connection: PoolConnection, id: string): Promise<void> => {
    await connection.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(readyDatabaseFor(id))}`)
}

export const prepareReadyCopy = async (
    connection: PoolConnection,
    snapshot: SnapshotMeta,
    isCancelled: () => boolean,
): Promise<void> => {
    const ready = readyDatabaseFor(snapshot.id)
    const source = storageDatabaseFor(snapshot.id)

    try {
        await dropReadyCopy(connection, snapshot.id)
        await connection.query(
            `CREATE DATABASE ${quoteIdentifier(ready)} CHARACTER SET ${snapshot.charset} COLLATE ${snapshot.collation}`,
        )
        await connection.query(`
            CREATE TABLE ${qualified(ready, metaTable)} (name VARCHAR(64) PRIMARY KEY, value LONGTEXT NOT NULL)
            ENGINE = InnoDB
        `)

        for (const table of snapshot.tables) {
            await createTable(connection, ready, table)
        }

        for (const table of snapshot.tables) {
            if (isCancelled()) {
                throw new CancelledError()
            }

            await copyRows(connection, source, ready, table)
        }

        await connection.query(`INSERT INTO ${qualified(ready, metaTable)} (name, value) VALUES ('ready', ?)`, [
            snapshot.id,
        ])
    } catch (error) {
        await dropReadyCopy(connection, snapshot.id)

        throw error
    }
}

const hasReadyCopy = async (connection: PoolConnection, snapshot: SnapshotMeta): Promise<boolean> => {
    const ready = readyDatabaseFor(snapshot.id)

    if (await readyCopyOf(connection, ready) !== snapshot.id) {
        return false
    }

    const present = new Set(await tablesIn(connection, ready))

    return present.size === snapshot.tables.length && snapshot.tables.every((table) => present.has(table.name))
}

export const listSnapshots = async (client: Client): Promise<Snapshot[]> => {
    const sizes = new Map((await select<{
        name: string
        size: string | null
    }>(client, `
        SELECT TABLE_SCHEMA AS name, SUM(DATA_LENGTH + INDEX_LENGTH) AS size
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA LIKE '\\_\\_strata\\_%'
        GROUP BY TABLE_SCHEMA
    `)).map((row) => [row.name, row.size]))
    const schemas = (await select<{
        name: string
    }>(client, `
        SELECT SCHEMA_NAME AS name
        FROM information_schema.SCHEMATA
        WHERE SCHEMA_NAME LIKE '\\_\\_strata\\_%'
    `)).map((row) => ({
        name: row.name,
        size: sizes.get(row.name) ?? null,
    }))
    const snapshots: Snapshot[] = []

    for (const schema of schemas.filter((item) => ! item.name.startsWith(readyPrefix))) {
        const meta = await readMeta(client, schema.name)

        if (meta !== null) {
            const ready = readyDatabaseFor(meta.id)

            snapshots.push({
                ...meta,
                storageDatabase: schema.name,
                sizeBytes: Number(schema.size ?? 0) + Number(sizes.get(ready) ?? 0),
                instant: sizes.has(ready) && await readyCopyOf(client, ready) === meta.id,
            })
        }
    }

    return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export const copyTablesLocked = async (
    connection: PoolConnection,
    from: string,
    to: string,
    tables: SnapshotTable[],
    progress: Progress,
    isCancelled: () => boolean,
): Promise<void> => {
    if (tables.length === 0) {
        return
    }

    const locks = [
        ...tables.map((table) => `${qualified(from, table.name)} READ`),
        ...tables.map((table) => `${qualified(to, table.name)} WRITE`),
    ]
    progress('waiting for table locks', null, 0, tables.length)
    await connection.query(`LOCK TABLES ${locks.join(', ')}`)

    try {
        for (const [index, table] of tables.entries()) {
            if (isCancelled()) {
                throw new CancelledError()
            }

            progress('copying', table.name, index, tables.length)
            await copyRows(connection, from, to, table)
        }
    } finally {
        await connection.query('UNLOCK TABLES')
    }
}

export type SaveRequest = {
    database: string
    name: string
    note: string
    kind: SnapshotMeta['kind']
    id: string
}

export const saveSnapshot = async (
    connection: PoolConnection,
    request: SaveRequest,
    journal: Journal,
    progress: Progress,
    isCancelled: () => boolean,
): Promise<SnapshotMeta> => {
    const storage = storageDatabaseFor(request.id)
    progress('reading schema', null, 0, 0)
    const state = await readState(connection, request.database)
    const meta: SnapshotMeta = {
        version: 1,
        id: request.id,
        name: request.name,
        note: request.note,
        kind: request.kind,
        sourceDatabase: request.database,
        createdAt: new Date().toISOString(),
        complete: false,
        ...state,
    }

    journal('creating-storage', {
        storageDatabase: storage,
    })
    await createStorage(connection, storage, meta)

    for (const table of state.tables) {
        await createTable(connection, storage, table)
    }

    await copyTablesLocked(connection, request.database, storage, state.tables, progress, isCancelled)
    meta.complete = true
    await writeMeta(connection, storage, meta)
    journal('done', {
        storageDatabase: storage,
    })

    return meta
}

export const discardSave = async (connection: PoolConnection, storage: string): Promise<void> => {
    const exists = await select(connection, 'SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [
        storage,
    ])

    if (exists.length === 0) {
        return
    }

    await connection.query(`DROP DATABASE ${quoteIdentifier(storage)}`)
}

export type RestoreRequest = {
    database: string
    snapshot: SnapshotMeta
    autoId: string
    autoName: string
    autoKind: SnapshotMeta['kind']
}

export type RestoreDetail = {
    autoDatabase: string
    definitionsDropped: boolean
    moved: boolean
    createdTables: string[]
}

export const tablesIn = async (connection: PoolConnection, database: string): Promise<string[]> =>
    (await select<{
        name: string
    }>(connection, `
        SELECT TABLE_NAME AS name FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME <> ?
    `, [database, metaTable])).map((row) => row.name)

const restoreWorkers = 3

const largestFirst = async (
    connection: PoolConnection,
    database: string,
    tables: SnapshotTable[],
): Promise<SnapshotTable[]> => {
    const sizes = new Map((await select<{
        name: string
        size: string | null
    }>(connection, `
        SELECT TABLE_NAME AS name, DATA_LENGTH + INDEX_LENGTH AS size FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ?
    `, [database])).map((row) => [row.name, Number(row.size ?? 0)]))

    return [...tables].sort((a, b) => (sizes.get(b.name) ?? 0) - (sizes.get(a.name) ?? 0))
}

const copyTablesInParallel = async (
    client: Client,
    from: string,
    to: string,
    tables: SnapshotTable[],
    progress: Progress,
    isCancelled: () => boolean,
): Promise<void> => {
    const pending = [...tables]
    const active = new Set<string>()
    let done = 0
    const failures: Error[] = []
    const report = () => progress('copying', [...active].join(', '), done, tables.length)
    const worker = async () => {
        try {
            await withSnapshotConnection(client, async (connection) => {
                let table = pending.shift()

                while (table !== undefined && failures.length === 0) {
                    if (isCancelled()) {
                        throw new CancelledError()
                    }

                    active.add(table.name)
                    report()
                    await copyRows(connection, from, to, table)
                    active.delete(table.name)
                    done += 1
                    report()
                    table = pending.shift()
                }
            })
        } catch (error) {
            failures.push(error as Error)
        }
    }

    await Promise.all(Array.from({
        length: Math.min(restoreWorkers, tables.length),
    }, worker))

    if (failures.length > 0) {
        throw failures[0]
    }
}

export const restoreSnapshot = async (
    client: Client,
    connection: PoolConnection,
    request: RestoreRequest,
    journal: Journal,
    progress: Progress,
    isCancelled: () => boolean,
): Promise<SnapshotMeta> => {
    const source = storageDatabaseFor(request.snapshot.id)
    const sourceTables = await tablesIn(connection, source)
    const missing = request.snapshot.tables.filter((table) => ! sourceTables.includes(table.name))

    if (! request.snapshot.complete || missing.length > 0) {
        throw new SnapshotError(`Saved state ${request.snapshot.name} is incomplete and cannot be restored`)
    }

    const instant = await hasReadyCopy(connection, request.snapshot)
    progress('saving the current state', null, 0, 0)
    const auto = storageDatabaseFor(request.autoId)
    const state = await readState(connection, request.database)
    const autoMeta: SnapshotMeta = {
        version: 1,
        id: request.autoId,
        name: request.autoName,
        note: '',
        kind: request.autoKind,
        sourceDatabase: request.database,
        createdAt: new Date().toISOString(),
        complete: false,
        ...state,
    }
    const detail: RestoreDetail = {
        autoDatabase: auto,
        definitionsDropped: false,
        moved: false,
        createdTables: [],
    }
    journal('creating-auto-save', {
        ...detail,
    })
    await createStorage(connection, auto, autoMeta)
    detail.definitionsDropped = true
    journal('dropping-definitions', {
        ...detail,
    })

    for (const definition of [...state.definitions].reverse()) {
        await dropDefinition(connection, request.database, definition)
    }

    journal('moving-tables', {
        ...detail,
    })

    if (state.tables.length > 0) {
        await connection.query(`RENAME TABLE ${state.tables.map((table) => `${qualified(request.database, table.name)}`
            + ` TO ${qualified(auto, table.name)}`).join(', ')}`)
    }

    detail.moved = true
    autoMeta.complete = true
    await writeMeta(connection, auto, autoMeta)
    journal('copying', {
        ...detail,
    })

    if (instant) {
        const ready = readyDatabaseFor(request.snapshot.id)
        progress('switching to the ready copy', null, 0, request.snapshot.tables.length)
        detail.createdTables = request.snapshot.tables.map((table) => table.name)
        journal('copying', {
            ...detail,
        })

        if (detail.createdTables.length > 0) {
            await connection.query(`RENAME TABLE ${detail.createdTables.map((table) => `${qualified(ready, table)}`
                + ` TO ${qualified(request.database, table)}`).join(', ')}`)
        }

        await dropReadyCopy(connection, request.snapshot.id)
    } else {
        for (const table of request.snapshot.tables) {
            if (isCancelled()) {
                throw new CancelledError()
            }

            progress('creating tables', table.name, 0, request.snapshot.tables.length)
            detail.createdTables.push(table.name)
            journal('copying', {
                ...detail,
            })
            await createTable(connection, request.database, table)
        }

        await copyTablesInParallel(client, source, request.database, await largestFirst(connection, source,
            request.snapshot.tables), progress, isCancelled)
    }

    progress('recreating views, routines, triggers and events', null, request.snapshot.tables.length,
        request.snapshot.tables.length)
    await createDefinitions(connection, request.database, request.snapshot.definitions)
    journal('done', {
        ...detail,
    })

    return autoMeta
}

export const rollbackRestore = async (
    connection: PoolConnection,
    database: string,
    detail: RestoreDetail,
): Promise<void> => {
    const autoMeta = await readMeta(connection, detail.autoDatabase)

    if (detail.definitionsDropped) {
        const current = await readState(connection, database).catch(() => null)

        for (const definition of [...current?.definitions ?? []].reverse()) {
            await dropDefinition(connection, database, definition)
        }
    }

    const present = await tablesIn(connection, database)

    for (const table of detail.createdTables.filter((name) => present.includes(name))) {
        await connection.query(`DROP TABLE ${qualified(database, table)}`)
    }

    const saved = await tablesIn(connection, detail.autoDatabase).catch(() => [] as string[])

    if (saved.length > 0) {
        await connection.query(`RENAME TABLE ${saved.map((table) => `${qualified(detail.autoDatabase, table)}`
            + ` TO ${qualified(database, table)}`).join(', ')}`)
    }

    if (detail.definitionsDropped && autoMeta !== null) {
        await createDefinitions(connection, database, autoMeta.definitions)
    }

    if ((await tablesIn(connection, detail.autoDatabase).catch(() => [] as string[])).length === 0) {
        await discardSave(connection, detail.autoDatabase)
    }
}

export const dropSnapshot = async (connection: PoolConnection, snapshot: Snapshot): Promise<void> => {
    if (! snapshot.storageDatabase.startsWith(snapshotPrefix)) {
        throw new SnapshotError(`${snapshot.storageDatabase} is not a saved state`)
    }

    const meta = await readMeta(connection, snapshot.storageDatabase)

    if (meta === null || meta.id !== snapshot.id) {
        throw new SnapshotError(`${snapshot.storageDatabase} has no matching state metadata`)
    }

    await dropReadyCopy(connection, snapshot.id)
    await connection.query(`DROP DATABASE ${quoteIdentifier(snapshot.storageDatabase)}`)
}

export type TableComparison = {
    table: string
    savedRows: number | null
    currentRows: number | null
    schemaChanged: boolean
}

const normalizeCreate = (sql: string): string => sql.replace(/ AUTO_INCREMENT=\d+/, '')

export const compareSnapshot = async (
    client: Client,
    snapshot: Snapshot,
    against: Snapshot | null,
): Promise<TableComparison[]> => {
    const other = against === null ? snapshot.sourceDatabase : against.storageDatabase
    const readCurrent = async (): Promise<SchemaState> => {
        const connection = await client.pool.getConnection()

        try {
            return await readState(connection, other)
        } finally {
            connection.release()
        }
    }

    const current = against === null ? await readCurrent() : against
    const names = [...new Set([...snapshot.tables, ...current.tables].map((table) => table.name))].sort()
    const count = async (database: string, table: string): Promise<number> => {
        const [row] = await select<{
            total: string
        }>(client, `SELECT COUNT(*) AS total FROM ${qualified(database, table)}`)

        return Number(row.total)
    }

    const result: TableComparison[] = []

    for (const name of names) {
        const saved = snapshot.tables.find((table) => table.name === name)
        const now = current.tables.find((table) => table.name === name)
        result.push({
            table: name,
            savedRows: saved === undefined ? null : await count(snapshot.storageDatabase, name),
            currentRows: now === undefined ? null : await count(other, name),
            schemaChanged: saved === undefined || now === undefined
                || normalizeCreate(saved.createSql) !== normalizeCreate(now.createSql),
        })
    }

    return result
}
