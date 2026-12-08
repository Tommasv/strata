import { createConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MigrationReport } from '../../src/migrationCheck/analyze.js'
import { createDatabase, dropDatabase, headers, host, query, testApp } from './helpers.js'

const database = 'strata_it_collect'
const other = 'strata_it_collect_other'
const context = testApp()
const root = `/api/c/it/db/${database}/query-stats`

type Settings = {
    slowLog: number
    longQueryTime: number
    logOutput: string
}

const settings = async (): Promise<Settings> => {
    const [row] = await query<Settings>('SELECT @@global.slow_query_log AS slowLog, '
        + '@@global.long_query_time AS longQueryTime, @@global.log_output AS logOutput')

    return {
        slowLog: Number(row.slowLog),
        longQueryTime: Number(row.longQueryTime),
        logOutput: row.logOutput,
    }
}

const call = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const response = await context.app.inject({
        method,
        url,
        headers,
        payload,
    })

    return {
        status: response.statusCode,
        body: response.json(),
    }
}

const application = async (database: string, statements: string[]): Promise<void> => {
    const connection = await createConnection({
        host,
        user: 'root',
        password: '',
        database,
    })

    try {
        for (const sql of statements) {
            await connection.query(sql)
        }
    } finally {
        await connection.end()
    }
}

let before: Settings

beforeAll(async () => {
    await createDatabase(database)
    await createDatabase(other)
    await query(`ALTER TABLE \`${database}\`.orders ADD INDEX orders_status (status),
        ADD INDEX orders_status_copy (status), ADD INDEX orders_reference (reference)`)
    before = await settings()
}, 120000)

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropDatabase(other)
})

describe('collecting queries', () => {
    it('is off until it is turned on for the database', async () => {
        const { status, body } = await call('GET', root)

        expect(status).toBe(200)
        expect(body.status).toMatchObject({
            enabled: false,
            source: 'slow-log',
            canEnable: true,
        })
        expect(body.groups).toEqual([])
        expect(await settings()).toEqual(before)
    })

    it('asks before it changes the server and refuses a read-only connection', async () => {
        const unconfirmed = await call('POST', `${root}/enable`, {
            thresholdMs: 0,
        })
        const readOnly = await call('POST', `/api/c/ro/db/${database}/query-stats/enable`, {
            thresholdMs: 0,
            confirmed: true,
        })

        expect(unconfirmed.status).toBe(409)
        expect(unconfirmed.body.confirmation).toBeDefined()
        expect(readOnly.status).toBe(400)
        expect(await settings()).toEqual(before)
    })

    it('collects the queries of the database by shape with the indexes they use', async () => {
        const enabled = await call('POST', `${root}/enable`, {
            thresholdMs: 0,
            confirmed: true,
        })

        expect(enabled.body.enabled).toBe(true)
        expect(await settings()).toMatchObject({
            slowLog: 1,
            longQueryTime: 0,
        })
        expect((await settings()).logOutput).toContain('TABLE')

        await application(database, [
            'SELECT COUNT(*) FROM orders WHERE status = \'paid\'',
            'SELECT COUNT(*) FROM orders WHERE status = \'new\'',
            'SELECT COUNT(*) FROM orders WHERE status = \'shipped\'',
            'SELECT * FROM orders WHERE total > 100 ORDER BY total DESC LIMIT 5',
        ])
        await application(other, ['SELECT COUNT(*) FROM orders WHERE reference = \'x\''])
        const harvested = await call('POST', `${root}/harvest`)
        const { body } = await call('GET', root)
        const byStatus = body.groups.find((group: {
            pattern: string
        }) => group.pattern.includes('status = ?'))

        expect(harvested.body.error).toBeNull()
        expect(byStatus).toMatchObject({
            count: 3,
            database,
        })
        expect(byStatus.keys.some((key: string) => key.startsWith('orders_status'))).toBe(true)
        expect(byStatus.totalMs).toBeGreaterThan(0)
        expect(body.groups.find((group: {
            pattern: string
        }) => group.pattern.includes('total > ?'))?.keys).toEqual([])
        expect(body.groups.some((group: {
            pattern: string
        }) => group.pattern.includes('reference'))).toBe(false)
    })

    it('filters by time window', async () => {
        const { body } = await call('GET', `${root}?from=${encodeURIComponent('2000-01-01T00:00:00Z')}&to=`
            + encodeURIComponent('2000-01-02T00:00:00Z'))
        const wrong = await call('GET', `${root}?from=yesterday`)

        expect(body.groups).toEqual([])
        expect(wrong.status).toBe(400)
    })

    it('compares queries before and after a marked change', async () => {
        const marker = await call('POST', `${root}/markers`, {
            label: 'Index on orders.total',
        })
        const empty = await call('POST', `${root}/markers`, {
            label: ' ',
        })
        const fresh = await call('GET', `${root}/compare?at=${encodeURIComponent(marker.body.at)}`)
        const listed = await call('GET', root)
        const delta = {
            database,
            hash: 'probe',
            pattern: 'SELECT * FROM orders WHERE total > ?',
            sample: 'SELECT * FROM orders WHERE total > 1',
            rowsExamined: null,
            rowsSent: null,
            seenAt: '2026-01-01T12:00:00.000Z',
        }
        context.store.queryStats.addDeltas('it', [{
            ...delta,
            bucket: '2026-01-01T09:55:00.000Z',
            calls: 10,
            totalMs: 1000,
            maxMs: 200,
        }, {
            ...delta,
            bucket: '2026-01-01T10:10:00.000Z',
            calls: 10,
            totalMs: 100,
            maxMs: 20,
        }])
        const old = await call('GET', `${root}/compare?at=${encodeURIComponent('2026-01-01T10:01:00Z')}`)

        expect(empty.status).toBe(400)
        expect(listed.body.markers[0].label).toBe('Index on orders.total')
        expect(fresh.body.groups.every((group: {
            after: unknown
        }) => group.after === null)).toBe(true)
        expect(old.body.groups.find((group: {
            hash: string
        }) => group.hash === 'probe')).toMatchObject({
            before: {
                count: 10,
                averageMs: 100,
            },
            after: {
                count: 10,
                averageMs: 10,
            },
            change: -90,
        })
    })

    it('finds duplicate and unused indexes', async () => {
        const { body } = await call('GET', `${root}/index-health`)
        const unused = body.unused.map((item: {
            index: string
        }) => item.index)

        expect(body.redundant).toEqual([expect.objectContaining({
            table: 'orders',
            index: 'orders_status_copy',
            coveredBy: 'orders_status',
            exact: true,
        })])
        expect(body.basis[0]).toBe('the collected queries')
        expect(unused).toContain('orders_reference')
        expect(unused).not.toContain('orders_status')
        expect(body.unused.find((item: {
            index: string
        }) => item.index === 'orders_customer')).toMatchObject({
            foreignKey: 'orders_customer',
            drop: null,
        })
    })

    it('tells the migration check which indexes queries use', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${database}/migration-check`,
            headers,
            payload: {
                sources: [{
                    file: 'm.sql',
                    sql: 'ALTER TABLE orders DROP INDEX orders_status, DROP INDEX orders_status_copy;\n'
                        + 'ALTER TABLE orders DROP INDEX orders_reference;',
                }],
            },
        })
        const report = response.json() as MigrationReport
        const [first, second] = report.statements.map((statement) => statement.findings
            .filter((finding) => finding.rule === 'drop-used-index'))

        expect(first.some((finding) => finding.severity === 'error' && finding.detail.includes('collected queries')))
            .toBe(true)
        expect(second).toEqual([])
    })

    it('switches the server settings back when collecting stops', async () => {
        const disabled = await call('POST', `${root}/disable`, {
            forget: true,
        })
        const { body } = await call('GET', root)

        expect(disabled.body.enabled).toBe(false)
        expect(await settings()).toEqual(before)
        expect(body.groups).toEqual([])
        expect(body.markers).toEqual([])
    })
})
