import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, rootConnection, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_slow'

type Group = {
    pattern: string
    database: string | null
    count: number
    totalMs: number
    rowsExamined: number | null
}

type Status = {
    available: boolean
    recording: boolean
    finishedAt: string | null
    total: number
    groups: Group[]
    notice: string | null
}

type Context = ReturnType<typeof testApp>

const request = (context: Context, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
    context.app.inject({
        method,
        url,
        headers,
        payload,
    })

const settings = () => query<{
    slowLog: number
    longQueryTime: string
    logOutput: string
}>('SELECT @@global.slow_query_log AS slowLog, @@global.long_query_time AS longQueryTime, '
    + '@@global.log_output AS logOutput')

const findGroup = (status: Status, pattern: string): Group | undefined =>
    status.groups.find((group) => group.pattern === pattern)

beforeAll(async () => {
    await createDatabase(database)
    await createPgDatabase(database)
}, 120000)

afterAll(async () => {
    await dropDatabase(database)
    await pgQuery('DROP EXTENSION IF EXISTS pg_stat_statements')
    await dropPgDatabase(database)
})

describe('slow queries on MariaDB', () => {
    it('records slow queries of other connections and restores the server settings', async () => {
        const context = testApp()
        const [before] = await settings()

        try {
            const idle = (await request(context, 'GET', '/api/c/it/slow')).json<Status>()
            const unconfirmed = await request(context, 'POST', '/api/c/it/slow/start', {
                minutes: 1,
                thresholdMs: 0,
            })
            const started = await request(context, 'POST', '/api/c/it/slow/start', {
                minutes: 1,
                thresholdMs: 0,
                confirmed: true,
            })
            const application = await rootConnection()
            await application.query(`USE ${database}`)

            for (const id of [1, 2, 3]) {
                await application.query('SELECT SLEEP(0.05), id FROM orders WHERE id = ?', [id])
            }

            await application.end()
            const recording = (await request(context, 'GET', '/api/c/it/slow')).json<Status>()
            const stopped = (await request(context, 'POST', '/api/c/it/slow/stop')).json<Status>()
            const [after] = await settings()
            const pattern = 'SELECT SLEEP(?), id FROM orders WHERE id = ?'

            expect(idle.notice).not.toBeNull()
            expect(unconfirmed.statusCode).toBe(409)
            expect(started.statusCode).toBe(200)
            expect(recording.recording).toBe(true)
            expect(findGroup(recording, pattern)).toMatchObject({
                database,
                count: 3,
            })
            expect(findGroup(recording, pattern)?.totalMs).toBeGreaterThanOrEqual(150)
            expect(recording.groups.some((group) => group.pattern.includes('mysql.slow_log'))).toBe(false)
            expect(stopped.recording).toBe(false)
            expect(stopped.finishedAt).not.toBeNull()
            expect(findGroup(stopped, pattern)?.count).toBe(3)
            expect(after).toEqual(before)
        } finally {
            await request(context, 'POST', '/api/c/it/slow/stop')
            await context.close()
        }
    })

    it('refuses to record on a read-only connection', async () => {
        const context = testApp()

        try {
            const response = await request(context, 'POST', '/api/c/ro/slow/start', {
                confirmed: true,
            })

            expect(response.statusCode).toBe(400)
        } finally {
            await context.close()
        }
    })

    it('reads an uploaded slow query log', async () => {
        const context = testApp()

        try {
            const response = await context.app.inject({
                method: 'POST',
                url: '/api/c/it/slow/file',
                headers: {
                    ...headers,
                    'content-type': 'application/octet-stream',
                },
                payload: Buffer.from([
                    '# Time: 241202 10:00:01',
                    '# User@Host: shop[shop] @ localhost []',
                    '# Thread_id: 5  Schema: shop  QC_hit: No',
                    '# Query_time: 2.000000  Lock_time: 0.000100  Rows_sent: 1  Rows_examined: 5000',
                    'SET timestamp=1733133601;',
                    'SELECT * FROM orders WHERE reference = \'A-1\';',
                    '',
                ].join('\n')),
            })

            expect(response.statusCode).toBe(200)
            expect(response.json()).toMatchObject({
                format: 'mariadb',
                total: 1,
                groups: [
                    {
                        pattern: 'SELECT * FROM orders WHERE reference = ?',
                        database: 'shop',
                        totalMs: 2000,
                        rowsExamined: 5000,
                    },
                ],
            })
        } finally {
            await context.close()
        }
    })
})

describe('slow queries on PostgreSQL', () => {
    it('measures pg_stat_statements from the start without changing the server', async () => {
        await pgQuery('DROP EXTENSION IF EXISTS pg_stat_statements')
        const context = testApp()

        try {
            const missing = (await request(context, 'GET', '/api/c/pg/slow')).json<Status>()
            await pgQuery('CREATE EXTENSION pg_stat_statements')
            const application = new pg.Client({
                host: pgHost,
                user: 'postgres',
                password: '',
                database,
            })
            await application.connect()
            await application.query('SELECT pg_sleep(0.05), id FROM orders WHERE id = 1')
            const started = await request(context, 'POST', '/api/c/pg/slow/start', {
                minutes: 1,
                thresholdMs: 20,
            })

            for (const id of [2, 3]) {
                await application.query(`SELECT pg_sleep(0.05), id FROM orders WHERE id = ${id}`)
            }

            await application.query('SELECT id FROM orders WHERE id = 4')
            await application.end()
            const recording = (await request(context, 'GET', '/api/c/pg/slow')).json<Status>()
            const stopped = (await request(context, 'POST', '/api/c/pg/slow/stop')).json<Status>()
            const slow = recording.groups.find((group) => group.pattern.startsWith('SELECT pg_sleep(?), id FROM'))

            expect(missing.available).toBe(false)
            expect(missing.notice).toContain('pg_stat_statements')
            expect(started.statusCode).toBe(200)
            expect(recording.recording).toBe(true)
            expect(slow).toMatchObject({
                database,
                count: 2,
            })
            expect(recording.groups.some((group) => group.pattern === 'SELECT id FROM orders WHERE id = ?'))
                .toBe(false)
            expect(stopped.finishedAt).not.toBeNull()
            expect(stopped.groups.find((group) => group.pattern === slow?.pattern)?.count).toBe(2)
        } finally {
            await request(context, 'POST', '/api/c/pg/slow/stop')
            await context.close()
        }
    })
})
