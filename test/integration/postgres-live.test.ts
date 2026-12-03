import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_live'

type Status = {
    active: boolean
    exact: boolean
    description: string
    notice: string
    queries: Array<{
        sql: string
        database: string | null
        thread: number
    }>
    groups: Array<{
        pattern: string
        count: number
        database: string | null
        repeatedInBurst: boolean
    }>
}

type Context = ReturnType<typeof testApp>

const request = (context: Context, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
    context.app.inject({
        method,
        url,
        headers,
        payload,
    })

const status = async (context: Context): Promise<Status> =>
    (await request(context, 'GET', `/api/c/pg/live?database=${database}`)).json()

const pause = (milliseconds: number) => new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
})

const application = async (): Promise<pg.Client> => {
    const client = new pg.Client({
        host: pgHost,
        user: 'postgres',
        password: '',
        database,
        application_name: 'shop-api',
    })
    await client.connect()

    return client
}

beforeAll(async () => {
    await pgQuery('DROP EXTENSION IF EXISTS pg_stat_statements')
    await createPgDatabase(database)
}, 120000)

afterAll(async () => {
    await pgQuery('DROP EXTENSION IF EXISTS pg_stat_statements')
    await dropPgDatabase(database)
})

describe('PostgreSQL live queries', () => {
    it('samples pg_stat_activity without changing the server', async () => {
        const context = testApp()
        const other = await application()

        try {
            const before = await status(context)
            const unconfirmed = await request(context, 'POST', '/api/c/pg/live/start', {})
            const started = await request(context, 'POST', '/api/c/pg/live/start', {
                confirmed: true,
            })

            for (const tag of ['alpha', 'beta']) {
                await other.query(`SELECT pg_sleep(0.6), '${tag}' AS tag`)
            }

            await pause(400)
            const watching = await status(context)
            await request(context, 'POST', '/api/c/pg/live/stop')
            const stopped = await status(context)

            expect(before.active).toBe(false)
            expect(before.description).toContain('four times a second')
            expect(before.notice).toContain('Nothing is changed on the server')
            expect(unconfirmed.statusCode).toBe(409)
            expect(started.statusCode, started.body).toBe(200)
            expect(watching.exact).toBe(false)
            expect(watching.queries.map((query) => query.sql)).toEqual([
                'SELECT pg_sleep(0.6), \'beta\' AS tag',
                'SELECT pg_sleep(0.6), \'alpha\' AS tag',
            ])
            expect(watching.queries.every((query) => query.database === database)).toBe(true)
            expect(watching.groups).toEqual([
                expect.objectContaining({
                    pattern: 'SELECT pg_sleep(?), ? AS tag',
                    count: 2,
                    repeatedInBurst: false,
                }),
            ])
            expect(stopped.active).toBe(false)
        } finally {
            await other.end()
            await context.close()
        }
    })

    it('counts every call exactly with pg_stat_statements and flags bursts', async () => {
        await pgQuery('CREATE EXTENSION pg_stat_statements')
        const context = testApp()
        const other = await application()

        try {
            await request(context, 'POST', '/api/c/pg/live/start', {
                confirmed: true,
            })

            for (let id = 1; id <= 12; id++) {
                await other.query('SELECT id, email FROM customers WHERE id = $1', [id])
            }

            await pause(1300)
            const watching = await status(context)
            const lookup = watching.groups.find((group) => group.pattern.includes('FROM customers'))

            expect(watching.exact).toBe(true)
            expect(watching.description).toContain('pg_stat_statements')
            expect(lookup).toMatchObject({
                pattern: 'SELECT id, email FROM customers WHERE id = $1',
                count: 12,
                database,
                repeatedInBurst: true,
            })
            expect(watching.groups.some((group) => group.pattern.includes('pg_stat_activity'))).toBe(false)
        } finally {
            await other.end()
            await context.close()
        }
    })
})
