import type { Connection as CoreConnection } from 'mysql2'
import { createPool, type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise'
import type { ConnectionConfig } from '../../config.js'
import { quoteIdentifier } from '../../sql.js'
import type { CellValue, Row } from '../types.js'

export type Client = {
    config: ConnectionConfig
    pool: Pool
    threadIds: Set<number>
    server: Promise<void> | null
}

export const createClient = (config: ConnectionConfig): Client => {
    const pool = createPool({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        connectionLimit: 6,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
        multipleStatements: false,
        charset: 'utf8mb4_unicode_ci',
        decimalNumbers: false,
    })
    const threadIds = new Set<number>()
    pool.on('connection', (connection) => {
        threadIds.add(connection.threadId)
    })

    return {
        config,
        pool,
        threadIds,
        server: null,
    }
}

const assertMariaDb = async (pool: Pool): Promise<void> => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT VERSION() AS version')
    const version = String(rows[0]?.version ?? '')

    if (! version.includes('MariaDB')) {
        throw new Error(`This server runs MySQL ${version}. Strata supports MariaDB, PostgreSQL and SQLite; `
            + 'MySQL is not supported yet')
    }
}

const checkedServer = (client: Client): Promise<void> => {
    client.server ??= assertMariaDb(client.pool).catch((error: unknown) => {
        client.server = null

        throw error
    })

    return client.server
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

export const select = async <T>(
    client: Client | PoolConnection,
    sql: string,
    values: unknown[] = [],
): Promise<T[]> => {
    if ('pool' in client) {
        await checkedServer(client)
    }

    const target = 'pool' in client ? client.pool : client
    const [rows] = await target.query<RowDataPacket[]>(sql, values)

    return rows as T[]
}

export const withConnection = async <T>(
    client: Client,
    work: (connection: PoolConnection) => Promise<T>,
): Promise<T> => {
    await checkedServer(client)
    const connection = await client.pool.getConnection()

    try {
        return await work(connection)
    } finally {
        connection.release()
    }
}

export const withTimeout = async <T>(
    connection: PoolConnection,
    seconds: number,
    work: () => Promise<T>,
): Promise<T> => {
    await connection.query('SET SESSION max_statement_time = ?', [seconds])

    try {
        return await work()
    } finally {
        await connection.query('SET SESSION max_statement_time = 0')
    }
}

export const withReadOnlyTransaction = async <T>(
    connection: PoolConnection,
    work: () => Promise<T>,
): Promise<T> => {
    await connection.query('SET SESSION TRANSACTION READ ONLY')

    try {
        await connection.query('START TRANSACTION READ ONLY')

        try {
            return await work()
        } finally {
            await connection.query('ROLLBACK')
        }
    } finally {
        await connection.query('SET SESSION TRANSACTION READ WRITE')
    }
}

export const coreOf = (connection: PoolConnection): CoreConnection =>
    connection.connection as unknown as CoreConnection

export const useDatabase = async (connection: PoolConnection, database: string): Promise<void> => {
    await connection.query(`USE ${quoteIdentifier(database)}`)
}
