import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createConnection, type Connection, type RowDataPacket } from 'mysql2/promise'
import { parseConfigDocument, type Config } from '../../src/config.js'
import { createApp } from '../../src/http/app.js'
import { splitStatements } from '../../src/sql.js'
import { createStore } from '../../src/store.js'
import { pgHost } from './pg-helpers.js'

export const host = process.env.STRATA_TEST_DB_HOST ?? '127.0.0.1'

export const rootConnection = (): Promise<Connection> => createConnection({
    host,
    user: 'root',
    password: '',
    dateStrings: true,
    multipleStatements: false,
})

const fixture = readFileSync(new URL('../fixtures/demo.sql', import.meta.url), 'utf8')

const section = (database: string): string[] => {
    const start = fixture.indexOf(`USE ${database};`)
    const end = fixture.indexOf('CREATE DATABASE', start)

    return splitStatements(fixture.slice(start + `USE ${database};`.length, end === -1 ? undefined : end))
}

export const createDatabase = async (name: string, from: 'shop' | 'blog' = 'shop'): Promise<void> => {
    const connection = await rootConnection()

    try {
        await connection.query(`DROP DATABASE IF EXISTS \`${name}\``)
        await connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
        await connection.query(`USE \`${name}\``)

        for (const statement of section(from)) {
            await connection.query(statement)
        }
    } finally {
        await connection.end()
    }
}

export const dropDatabase = async (name: string): Promise<void> => {
    const connection = await rootConnection()

    try {
        await connection.query(`DROP DATABASE IF EXISTS \`${name}\``)
    } finally {
        await connection.end()
    }
}

export const query = async <T = RowDataPacket>(sql: string, values: unknown[] = []): Promise<T[]> => {
    const connection = await rootConnection()

    try {
        const [rows] = await connection.query<RowDataPacket[]>(sql, values)

        return rows as T[]
    } finally {
        await connection.end()
    }
}

export const fingerprint = async (database: string): Promise<Record<string, unknown>> => {
    const tables = await query<{
        name: string
    }>(`
        SELECT TABLE_NAME AS name FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME
    `, [database])
    const result: Record<string, unknown> = {}

    for (const table of tables) {
        const [create] = await query<Record<string, string>>(`SHOW CREATE TABLE \`${database}\`.\`${table.name}\``)
        const order = (await query<{
            name: string
        }>(`
            SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION
        `, [database, table.name])).map((column) => `\`${column.name}\``).join(', ')
        const rows = await query(`SELECT * FROM \`${database}\`.\`${table.name}\` ORDER BY ${order}`)
        const checksum = createHash('sha1').update(JSON.stringify(rows)).digest('hex')
        const [status] = await query<{
            value: string | null
        }>(`
            SELECT AUTO_INCREMENT AS value FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        `, [database, table.name])
        result[`table:${table.name}`] = {
            create: create['Create Table'].replace(/ AUTO_INCREMENT=\d+/, ''),
            checksum,
            autoIncrement: status.value,
        }
    }

    result.views = (await query<{
        name: string
    }>(
        'SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
        [database],
    )).map((row) => row.name)
    result.triggers = (await query<{
        name: string
    }>(
        'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY 1',
        [database],
    )).map((row) => row.name)
    result.routines = (await query<{
        name: string
    }>(
        'SELECT ROUTINE_NAME AS name FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY 1',
        [database],
    )).map((row) => row.name)

    return result
}

export const sqliteDirectory = '/tmp/strata-it-sqlite'

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
    dataDir: '/tmp',
    port: 0,
    listenHost: '127.0.0.1',
    ...parseConfigDocument(`
connections:
    - id: it
      label: Integration
      host: ${host}
      user: root
      password: ''
      mode: readWrite
      writable: ['strata_it_*']
    - id: ro
      label: Read only
      host: ${host}
      user: root
      password: ''
      mode: readOnly
    - id: pg
      label: Integration PostgreSQL
      engine: postgres
      host: ${pgHost}
      user: postgres
      password: ''
      mode: readWrite
      writable: ['strata_it_*']
    - id: lite
      label: Integration SQLite
      engine: sqlite
      path: ${sqliteDirectory}
      mode: readWrite
      writable: ['strata_it_*']
instantRestoreMiB: 0
`),
    ...overrides,
})

export const testApp = (overrides: Partial<Config> = {}) => {
    const store = createStore(':memory:')
    const created = createApp({
        config: testConfig(overrides),
        store,
        uiDir: null,
    })

    return {
        ...created,
        store,
        close: async () => {
            await created.close()
            store.close()
        },
    }
}

export const headers = {
    host: 'localhost',
    'x-strata': '1',
}
