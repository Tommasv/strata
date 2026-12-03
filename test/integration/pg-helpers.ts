import { readFileSync } from 'node:fs'
import pg from 'pg'

export const pgHost = process.env.STRATA_TEST_PG_HOST ?? '127.0.0.1'

const fixture = readFileSync(new URL('../fixtures/demo-postgres.sql', import.meta.url), 'utf8')

const section = (database: 'shop' | 'blog'): string => {
    const marker = `\\connect ${database}`
    const start = fixture.indexOf(marker) + marker.length
    const end = fixture.indexOf('CREATE DATABASE', start)

    return fixture.slice(start, end === -1 ? undefined : end)
}

export const pgQuery = async <T = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
    database = 'postgres',
): Promise<T[]> => {
    const client = new pg.Client({
        host: pgHost,
        user: 'postgres',
        password: '',
        database,
    })
    await client.connect()

    try {
        return (await client.query(sql, values)).rows as T[]
    } finally {
        await client.end()
    }
}

export const dropPgDatabase = async (name: string): Promise<void> => {
    await pgQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
}

export const createPgDatabase = async (name: string, from: 'shop' | 'blog' = 'shop'): Promise<void> => {
    await dropPgDatabase(name)
    await pgQuery(`CREATE DATABASE "${name}"`)
    await pgQuery(section(from), [], name)
}

export const pgDatabases = async (prefix: string): Promise<string[]> => (await pgQuery<{
    name: string
}>('SELECT datname AS name FROM pg_database WHERE datname LIKE $1 ORDER BY 1', [`${prefix}%`]))
    .map((row) => row.name)
