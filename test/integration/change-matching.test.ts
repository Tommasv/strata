import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, sqliteDirectory, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const database = 'strata_it_matching'
const outside = 'strata_out_matching'
const sqliteFile = join(sqliteDirectory, `${database}.sqlite`)
const context = testApp()

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

type Engine = {
    connection: string
    view: string
    count: (where: string) => Promise<number>
    run: (sql: string) => Promise<void>
}

const sqliteRun = (sql: string): Record<string, unknown>[] => {
    const connection = new Database(sqliteFile)

    try {
        const statement = connection.prepare(sql)

        if (statement.reader) {
            return statement.all() as Record<string, unknown>[]
        }

        statement.run()

        return []
    } finally {
        connection.close()
    }
}

const engines: Record<string, Engine> = {
    MariaDB: {
        connection: 'it',
        view: 'paid_orders',
        count: async (where) => Number((await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM \`${database}\`.orders WHERE ${where}`))[0].total),
        run: async (sql) => {
            await query(sql.replaceAll('orders', `\`${database}\`.orders`))
        },
    },
    PostgreSQL: {
        connection: 'pg',
        view: 'paid_orders',
        count: async (where) => Number((await pgQuery<{
            total: string
        }>(`SELECT count(*) AS total FROM orders WHERE ${where}`, [], database))[0].total),
        run: async (sql) => {
            await pgQuery(sql, [], database)
        },
    },
    SQLite: {
        connection: 'lite',
        view: 'order_totals',
        count: async (where) => Number(sqliteRun(`SELECT count(*) AS total FROM orders WHERE ${where}`)[0].total),
        run: async (sql) => {
            sqliteRun(sql)
        },
    },
}

const prefix = [
    {
        column: 'reference',
        operator: 'startsWith',
        value: 'R0000001',
    },
]

beforeAll(async () => {
    await createDatabase(database)
    await createDatabase(outside)
    await createPgDatabase(database)
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
    rmSync(sqliteFile, {
        force: true,
    })
    const connection = new Database(sqliteFile)
    connection.exec(readFileSync(new URL('../fixtures/demo-sqlite.sql', import.meta.url), 'utf8'))
    connection.close()
}, 120000)

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropDatabase(outside)
    await dropPgDatabase(database)
    rmSync(sqliteFile, {
        force: true,
    })
})

describe.each(Object.entries(engines))('changing all rows matching the filters in %s', (_name, engine) => {
    const url = (table: string) => `/api/c/${engine.connection}/db/${database}/tables/${table}/change-matching`

    it('previews the statement with the number of matching rows and updates them after a typed confirmation',
        async () => {
            const request = {
                action: 'update',
                filters: prefix,
                values: {
                    status: 'it\'s held',
                },
            }
            const preview = await post(url('orders'), {
                ...request,
                preview: true,
            })

            expect(preview.statusCode).toBe(200)
            expect(preview.json().count).toBe(10)
            expect(preview.json().sql)
                .toMatch(/^UPDATE .*orders.* SET .*status.* = 'it(''|\\')s held' WHERE .*reference/)
            expect(preview.json().sql).toContain('R0000001%')

            const unconfirmed = await post(url('orders'), {
                ...request,
                expected: 10,
            })

            expect(unconfirmed.statusCode).toBe(409)
            expect(unconfirmed.json().confirmation).toBe('typed')
            expect(unconfirmed.json().expected).toBe('orders')
            expect(await engine.count('status = \'it\'\'s held\'')).toBe(0)

            const changed = await post(url('orders'), {
                ...request,
                expected: 10,
                confirmText: 'orders',
            })

            expect(changed.statusCode).toBe(200)
            expect(changed.json().changed).toBe(10)
            expect(await engine.count('status = \'it\'\'s held\'')).toBe(10)
        })

    it('changes nothing when the matching rows differ from the preview', async () => {
        await engine.run('INSERT INTO orders (customer_id, status, total, created_at, reference) '
            + 'VALUES (1, \'new\', 0, \'2024-01-01 00:00:00\', \'BULK-1\'), (1, \'new\', 0, \'2024-01-01 00:00:00\', '
            + '\'BULK-2\')')
        const filters = [
            {
                column: 'reference',
                operator: 'startsWith',
                value: 'BULK-',
            },
        ]
        const stale = await post(url('orders'), {
            action: 'update',
            filters,
            values: {
                status: 'stale',
            },
            expected: 1,
            confirmText: 'orders',
        })

        expect(stale.statusCode).toBe(409)
        expect(stale.json().error).toContain('nothing was changed')
        expect(await engine.count('status = \'stale\'')).toBe(0)

        const deleted = await post(url('orders'), {
            action: 'delete',
            filters,
            expected: 2,
            confirmText: 'orders',
        })

        expect(deleted.json().changed).toBe(2)
        expect(await engine.count('reference LIKE \'BULK-%\'')).toBe(0)
    })

    it('binds filter values instead of pasting them into the statement', async () => {
        const total = await engine.count('1 = 1')
        const filters = [
            {
                column: 'reference',
                operator: 'eq',
                value: 'x\' OR \'1\' = \'1',
            },
        ]
        const preview = await post(url('orders'), {
            action: 'delete',
            filters,
            preview: true,
        })

        expect(preview.json().count).toBe(0)

        const deleted = await post(url('orders'), {
            action: 'delete',
            filters,
            expected: 0,
            confirmText: 'orders',
        })

        expect(deleted.json().changed).toBe(0)
        expect(await engine.count('1 = 1')).toBe(total)
    })

    it('rejects views, unknown or generated columns, unknown operators and odd values', async () => {
        const cases = [
            {
                table: engine.view,
                body: {
                    action: 'delete',
                    filters: [],
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'update',
                    filters: prefix,
                    values: {
                        missing: 'x',
                    },
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'update',
                    filters: [
                        {
                            column: 'missing',
                            operator: 'eq',
                            value: '1',
                        },
                    ],
                    values: {
                        status: 'x',
                    },
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'update',
                    filters: prefix,
                    values: {},
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'update',
                    filters: prefix,
                    values: {
                        status: {
                            toSqlString: 'x',
                        },
                    },
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'drop',
                    filters: prefix,
                },
            },
            {
                table: 'orders',
                body: {
                    action: 'delete',
                    filters: [
                        {
                            column: 'status',
                            operator: 'raw',
                            value: '1 = 1',
                        },
                    ],
                },
            },
        ]

        for (const item of cases) {
            const response = await post(url(item.table), {
                ...item.body,
                preview: true,
            })

            expect(response.statusCode, JSON.stringify(item)).toBe(400)
        }
    })

    it('rolls back every row when one of them cannot be deleted', async () => {
        const customers = Number((await post(`/api/c/${engine.connection}/db/${database}/tables/customers/count`, {
            filters: [],
        })).json().count)
        const filters = [
            {
                column: 'id',
                operator: 'lte',
                value: '3',
            },
        ]
        const preview = await post(url('customers'), {
            action: 'delete',
            filters,
            preview: true,
        })
        const response = await post(url('customers'), {
            action: 'delete',
            filters,
            expected: preview.json().count,
            confirmText: 'customers',
        })

        expect(response.statusCode).toBeGreaterThanOrEqual(400)
        expect((await post(`/api/c/${engine.connection}/db/${database}/tables/customers/count`, {
            filters: [],
        })).json().count).toBe(customers)
    })
})

describe('who may change all matching rows', () => {
    it('refuses read-only connections and databases outside the writable list', async () => {
        const readOnly = await post(`/api/c/ro/db/${database}/tables/orders/change-matching`, {
            action: 'delete',
            filters: [],
            preview: true,
        })
        const notListed = await post(`/api/c/it/db/${outside}/tables/orders/change-matching`, {
            action: 'delete',
            filters: [],
            expected: 20000,
            confirmText: 'orders',
        })

        expect(readOnly.statusCode).toBe(403)
        expect(notListed.statusCode).toBe(403)
        expect(notListed.json().error).toContain('writable list')
        expect(Number((await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM \`${outside}\`.orders`))[0].total)).toBe(20000)
    })
})
