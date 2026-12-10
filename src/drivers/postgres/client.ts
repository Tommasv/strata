import pg from 'pg'
import type { ConnectionConfig } from '../../config.js'
import type { CellValue, Row } from '../types.js'

const { Pool, types } = pg

export type PoolClient = pg.PoolClient

export type PgClient = {
    config: ConnectionConfig
    pool: (database: string) => pg.Pool
    release: (database: string) => Promise<void>
    ownProcesses: Set<number>
    close: () => Promise<void>
}

const catalogTextTypes = new Set([
    types.builtins.DATE,
    types.builtins.TIME,
    types.builtins.TIMETZ,
    types.builtins.TIMESTAMP,
    types.builtins.TIMESTAMPTZ,
    types.builtins.INTERVAL,
    types.builtins.INT8,
    types.builtins.NUMERIC,
    types.builtins.MONEY,
])

export const singleStatement = {
    queryMode: 'extended',
}

export const catalogTypes = {
    getTypeParser: (oid: number, format?: 'text' | 'binary') => catalogTextTypes.has(oid)
        ? (value: string) => value
        : types.getTypeParser(oid, format ?? 'text'),
}

const parsedTypes = new Set([
    types.builtins.BOOL,
    types.builtins.INT2,
    types.builtins.INT4,
    types.builtins.OID,
    types.builtins.FLOAT4,
    types.builtins.FLOAT8,
    types.builtins.BYTEA,
])

export const dataTypes = {
    getTypeParser: (oid: number, format?: 'text' | 'binary') => parsedTypes.has(oid)
        ? types.getTypeParser(oid, format ?? 'text')
        : (value: string) => value,
}

export const createPgClient = (config: ConnectionConfig): PgClient => {
    const pools = new Map<string, pg.Pool>()
    const ownProcesses = new Set<number>()

    const pool = (database: string): pg.Pool => {
        const existing = pools.get(database)

        if (existing !== undefined) {
            return existing
        }

        const created = new Pool({
            host: config.host,
            port: config.port,
            user: config.user,
            password: config.password,
            database,
            max: 4,
            idleTimeoutMillis: 5000,
            connectionTimeoutMillis: 10000,
            application_name: 'strata',
            types: catalogTypes,
        })
        created.on('connect', (connection) => {
            const processId = (connection as unknown as {
                processID: number
            }).processID
            ownProcesses.add(processId)
            connection.on('end', () => ownProcesses.delete(processId))
        })
        created.on('error', () => undefined)
        pools.set(database, created)

        return created
    }

    const release = async (database: string): Promise<void> => {
        const existing = pools.get(database)

        if (existing === undefined) {
            return
        }

        pools.delete(database)
        await existing.end()
    }

    return {
        config,
        pool,
        release,
        ownProcesses,
        close: async () => {
            await Promise.all([...pools.keys()].map(release))
        },
    }
}

const binaryPreviewBytes = 32

export const normalizeValue = (value: unknown): CellValue => {
    if (value === null || value === undefined) {
        return null
    }

    if (Buffer.isBuffer(value)) {
        return {
            binary: true,
            length: value.length,
            hex: value.subarray(0, binaryPreviewBytes).toString('hex'),
        }
    }

    if (typeof value === 'bigint') {
        return value.toString()
    }

    if (value instanceof Date) {
        return value.toISOString()
    }

    if (typeof value === 'object') {
        return JSON.stringify(value)
    }

    return value as CellValue
}

export const normalizeRow = (row: Record<string, unknown>): Row => {
    const result: Row = {}

    for (const [key, value] of Object.entries(row)) {
        result[key] = normalizeValue(value)
    }

    return result
}

export const select = async <T = Record<string, unknown>>(
    target: pg.Pool | PoolClient,
    sql: string,
    values: unknown[] = [],
    parsers: pg.CustomTypesConfig = catalogTypes,
    single = false,
): Promise<T[]> => (await target.query({
    text: sql,
    values,
    types: parsers,
    ...single ? singleStatement : {},
})).rows as T[]

export const serverVersion = async (client: PgClient): Promise<number> => {
    const [row] = await select<{
        version: number
    }>(client.pool(client.config.database), 'SELECT current_setting(\'server_version_num\')::int AS version')

    return row.version
}

export const withConnection = async <T>(
    client: PgClient,
    database: string,
    work: (connection: PoolClient) => Promise<T>,
): Promise<T> => {
    const connection = await client.pool(database).connect()

    try {
        return await work(connection)
    } finally {
        connection.release()
    }
}

export const inTransaction = async <T>(
    connection: PoolClient,
    begin: string,
    work: () => Promise<T>,
    commit = true,
): Promise<T> => {
    await connection.query(begin)

    try {
        const result = await work()
        await connection.query(commit ? 'COMMIT' : 'ROLLBACK')

        return result
    } catch (error) {
        await connection.query('ROLLBACK').catch(() => undefined)
        throw error
    }
}

export const setStatementTimeout = async (connection: PoolClient, seconds: number): Promise<void> => {
    await connection.query(`SET LOCAL statement_timeout = ${Math.max(Math.round(seconds * 1000), 1)}`)
}

export const readOnly = <T>(
    client: PgClient,
    database: string,
    timeoutSeconds: number,
    work: (connection: PoolClient) => Promise<T>,
): Promise<T> => withConnection(client, database, (connection) => inTransaction(
    connection,
    'BEGIN TRANSACTION READ ONLY',
    async () => {
        await setStatementTimeout(connection, timeoutSeconds)

        return work(connection)
    },
    false,
))
