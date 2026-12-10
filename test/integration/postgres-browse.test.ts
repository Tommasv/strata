import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_browse'
const blog = 'strata_it_pg_blog'
const outside = 'outside_pg_scope'
const context = testApp()
const base = `/api/c/pg/db/${database}`

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const get = (url: string) => context.app.inject({
    method: 'GET',
    url,
    headers,
})

type Page = {
    rows: Array<Record<string, unknown>>
    hasMore: boolean
    nextCursor: unknown[] | null
    sql: string
}

beforeAll(async () => {
    await createPgDatabase(database)
    await createPgDatabase(blog, 'blog')
    await dropPgDatabase(outside)
    await pgQuery(`CREATE DATABASE ${outside}`)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropPgDatabase(database)
    await dropPgDatabase(blog)
    await dropPgDatabase(outside)
})

describe('PostgreSQL enum columns', () => {
    it('lists the labels of an enum type in their order', async () => {
        await pgQuery('CREATE TYPE mood AS ENUM (\'sad\', \'ok\', \'happy\')', [], database)
        await pgQuery('CREATE TABLE moods (id int PRIMARY KEY, mood mood, note text)', [], database)
        const structure = (await get(`${base}/tables/moods`)).json() as {
            columns: Array<{
                name: string
                dataType: string
                options?: string[]
            }>
        }

        expect(structure.columns.map((column) => [column.name, column.dataType, column.options])).toEqual([
            ['id', 'int', undefined],
            ['mood', 'enum', ['sad', 'ok', 'happy']],
            ['note', 'text', undefined],
        ])
        await pgQuery('DROP TABLE moods; DROP TYPE mood', [], database)
    })
})

describe('PostgreSQL connections and databases', () => {
    it('reports the engine and the features it supports', async () => {
        const connections = (await get('/api/connections')).json() as Array<{
            id: string
            engine: string
            features: Record<string, boolean>
        }>
        const connection = defined(connections.find((item) => item.id === 'pg'))

        expect(connection.engine).toBe('postgres')
        expect(Object.values(connection.features).every(Boolean)).toBe(true)
    })

    it('lists databases with sizes and marks the system databases read-only', async () => {
        const databases = (await get('/api/c/pg/databases')).json() as Array<{
            name: string
            tables: number
            sizeBytes: number
            writable: boolean
            system: boolean
        }>
        const shop = defined(databases.find((item) => item.name === database))
        const system = defined(databases.find((item) => item.name === 'postgres'))

        expect(shop.tables).toBe(7)
        expect(shop.sizeBytes).toBeGreaterThan(0)
        expect(shop.writable).toBe(true)
        expect(system.system).toBe(true)
        expect(system.writable).toBe(false)
        expect(databases.some((item) => item.name === 'template0')).toBe(false)
        expect(databases.find((item) => item.name === outside)?.writable).toBe(false)
    })

    it('lists tables of every schema, public ones without a prefix', async () => {
        const tables = (await get(`${base}/tables`)).json() as Array<{
            name: string
            schema: string
            type: string
            estimatedRows: number
        }>

        expect(tables.map((table) => table.name)).toEqual([
            'customers',
            'order_items',
            'orders',
            'paid_orders',
            'products',
            'settings',
            'audit.events',
        ])
        expect(tables.find((table) => table.name === 'audit.events')?.schema).toBe('audit')
        expect(tables.find((table) => table.name === 'paid_orders')?.type).toBe('view')
        expect(tables.find((table) => table.name === 'orders')?.estimatedRows).toBe(20000)
    })

    it('describes a table with keys, references across schemas and its definition', async () => {
        const structure = (await get(`${base}/tables/orders`)).json() as {
            primaryKey: string[]
            columns: Array<{
                name: string
                dataType: string
                extra: string
                key: string
            }>
            indexes: Array<{
                name: string
                primary: boolean
            }>
            foreignKeys: Array<{
                columns: string[]
                referencedTable: string
            }>
            referencedBy: Array<{
                table: string
            }>
            createSql: string
        }

        expect(structure.primaryKey).toEqual(['id'])
        expect(structure.columns.find((column) => column.name === 'id')).toMatchObject({
            dataType: 'int',
            extra: 'identity',
            key: 'PRI',
        })
        expect(structure.columns.find((column) => column.name === 'total')?.dataType).toBe('decimal')
        expect(structure.indexes.find((index) => index.primary)?.name).toBe('orders_pkey')
        expect(structure.foreignKeys).toEqual([
            expect.objectContaining({
                columns: ['customer_id'],
                referencedTable: 'customers',
            }),
        ])
        expect(structure.referencedBy.map((key) => key.table).sort()).toEqual(['audit.events', 'order_items'])
        expect(structure.createSql).toContain('CREATE TABLE "public"."orders"')
        expect(structure.createSql).toContain('CREATE INDEX orders_created_at')

        const events = (await get(`${base}/tables/audit.events`)).json() as {
            columns: Array<{
                name: string
                generated: boolean
            }>
            foreignKeys: Array<{
                referencedTable: string
            }>
        }

        expect(events.columns.find((column) => column.name === 'id')?.generated).toBe(true)
        expect(events.foreignKeys[0].referencedTable).toBe('orders')
    })

    it('answers 404 for unknown tables and databases', async () => {
        expect((await get(`${base}/tables/missing`)).statusCode).toBe(404)
        expect((await get('/api/c/pg/db/strata_it_missing/tables')).statusCode).toBe(404)
    })
})

describe('PostgreSQL browsing', () => {
    it('pages by primary key with a cursor', async () => {
        const first = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
        })).json() as Page

        expect(first.rows).toHaveLength(50)
        expect(first.hasMore).toBe(true)
        expect(first.nextCursor).toEqual([50])
        expect(first.sql).toBe('SELECT * FROM "public"."orders" ORDER BY "id" ASC LIMIT 51')

        const second = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
            after: first.nextCursor,
        })).json() as Page

        expect(second.rows[0].id).toBe(51)

        const descending = (await post(`${base}/tables/orders/rows`, {
            limit: 5,
            direction: 'desc',
            after: [10],
        })).json() as Page

        expect(descending.rows.map((row) => row.id)).toEqual([9, 8, 7, 6, 5])
    })

    it('pages a composite primary key', async () => {
        const page = (await post(`${base}/tables/order_items/rows`, {
            limit: 3,
            after: [1, 2],
        })).json() as Page

        expect(page.rows.map((row) => [row.order_id, row.line])).toEqual([[2, 1], [2, 2], [3, 1]])
    })

    it('filters, sorts and counts exactly', async () => {
        const filters = [
            {
                column: 'status',
                operator: 'eq',
                value: 'paid',
            },
            {
                column: 'reference',
                operator: 'contains',
                value: 'r0000001',
            },
        ]
        const page = (await post(`${base}/tables/orders/rows`, {
            filters,
            sort: 'total',
            direction: 'desc',
            limit: 5,
        })).json() as Page
        const count = (await post(`${base}/tables/orders/count`, {
            filters,
        })).json() as {
            count: number
        }

        expect(page.rows.every((row) => row.status === 'paid')).toBe(true)
        expect(page.sql).toContain('"reference"::text ILIKE \'%r0000001%\'')
        expect(page.sql).toContain('OFFSET 0')
        expect(count.count).toBe((await pgQuery<{
            total: number
        }>('SELECT count(*)::int AS total FROM orders WHERE status = $1 AND reference ILIKE $2', ['paid', '%r0000001%'],
            database))[0].total)
        expect(count.count).toBeGreaterThan(0)

        const listed = (await post(`${base}/tables/orders/count`, {
            filters: [
                {
                    column: 'id',
                    operator: 'in',
                    value: '1, 2, 3',
                },
            ],
        })).json() as {
            count: number
        }
        const empty = (await post(`${base}/tables/customers/count`, {
            filters: [
                {
                    column: 'phone',
                    operator: 'null',
                },
            ],
        })).json() as {
            count: number
        }

        expect(listed.count).toBe(3)
        expect(empty.count).toBe(1666)
    })

    it('filters by several values and ranges and counts the values of a column', async () => {
        const count = async (filters: unknown[]) => ((await post(`${base}/tables/orders/count`, {
            filters,
        })).json() as {
            count: number
        }).count
        const expected = async (where: string) => (await pgQuery<{
            total: number
        }>(`SELECT count(*)::int AS total FROM orders WHERE ${where}`, [], database))[0].total
        const values = (await post(`${base}/tables/orders/values`, {
            column: 'status',
            filters: [
                {
                    column: 'total',
                    operator: 'between',
                    value: ['100', '500'],
                },
            ],
        })).json() as {
            values: Array<{
                value: string
                count: number
            }>
        }
        const grouped = await pgQuery<{
            status: string
            total: number
        }>(`SELECT status, count(*)::int AS total FROM orders WHERE total BETWEEN 100 AND 500
            GROUP BY status ORDER BY total DESC, status`, [], database)

        expect(await count([
            {
                column: 'status',
                operator: 'in',
                value: ['paid', 'shipped'],
            },
        ])).toBe(await expected("status IN ('paid', 'shipped')"))
        expect(await count([
            {
                column: 'status',
                operator: 'notIn',
                value: ['paid'],
            },
        ])).toBe(await expected("status <> 'paid'"))
        expect(await count([
            {
                column: 'created_at',
                operator: 'between',
                value: ['2024-02-10', '2024-02-20 23:59:59.999999'],
            },
        ])).toBe(await expected("created_at BETWEEN '2024-02-10' AND '2024-02-20 23:59:59.999999'"))
        expect(values.values).toEqual(grouped.map((row) => ({
            value: row.status,
            count: row.total,
        })))
    })

    it('finds the smallest and largest value of a column among the filtered rows', async () => {
        const range = async (column: string, filters: unknown[]) => post(`${base}/tables/orders/range`, {
            column,
            filters,
        })
        const filtered = await range('total', [
            {
                column: 'status',
                operator: 'in',
                value: ['paid'],
            },
        ])
        const expected = (await pgQuery<{
            low: string
            high: string
        }>("SELECT min(total)::text AS low, max(total)::text AS high FROM orders WHERE status = 'paid'", [],
            database))[0]
        const empty = await range('total', [
            {
                column: 'status',
                operator: 'in',
                value: ['nothing like this'],
            },
        ])
        const unknown = await range('nope', [])

        expect(filtered.statusCode).toBe(200)
        expect(filtered.json()).toEqual({
            min: expected.low,
            max: expected.high,
        })
        expect(empty.json()).toEqual({
            min: null,
            max: null,
        })
        expect(unknown.statusCode).toBe(400)
    })

    it('rejects unknown columns and reports invalid values as a bad request', async () => {
        const unknown = await post(`${base}/tables/orders/rows`, {
            filters: [
                {
                    column: 'nope',
                    operator: 'eq',
                    value: '1',
                },
            ],
        })
        const invalid = await post(`${base}/tables/orders/rows`, {
            filters: [
                {
                    column: 'id',
                    operator: 'eq',
                    value: 'abc',
                },
            ],
        })

        expect(unknown.statusCode).toBe(400)
        expect(invalid.statusCode).toBe(400)
        expect(invalid.json().error).toContain('invalid input syntax for type integer')
    })

    it('returns JSON, arrays, binary values and timestamps as readable cells', async () => {
        const products = (await post(`${base}/tables/products/rows`, {
            limit: 4,
        })).json() as Page
        const settings = (await post(`${base}/tables/settings/rows`, {})).json() as Page
        const customers = (await post(`${base}/tables/customers/rows`, {
            limit: 5,
        })).json() as Page

        expect(products.rows[3].tags).toBe('{sale,demo}')
        expect(products.rows[0].price_with_vat).toBe('13.31')
        expect(settings.rows.find((row) => row.name === 'logo')?.payload).toEqual({
            binary: true,
            length: 8,
            hex: '89504e470d0a1a0a',
        })
        expect(customers.rows[4].preferences).toBe('{"language": "cs", "newsletter": false}')
        expect(customers.rows[0].created_at).toBe('2024-01-01 00:01:00')
    })

    it('counts the rows that reference a row, also from another schema', async () => {
        const references = (await post(`${base}/tables/orders/references`, {
            row: {
                id: 1,
            },
        })).json() as Array<{
            table: string
            count: number
        }>

        expect(references).toEqual(expect.arrayContaining([
            expect.objectContaining({
                table: 'order_items',
                count: 2,
            }),
            expect.objectContaining({
                table: 'audit.events',
                count: 0,
            }),
        ]))
    })

    it('shows declared and inferred relations', async () => {
        const shop = (await get(`${base}/relations`)).json() as {
            tables: Array<{
                name: string
            }>
            foreignKeys: Array<{
                table: string
                referencedTable: string
                inferred: boolean
            }>
        }
        const posts = (await get(`/api/c/pg/db/${blog}/relations`)).json() as typeof shop

        expect(shop.tables.map((table) => table.name)).toContain('audit.events')
        expect(shop.foreignKeys.filter((key) => ! key.inferred)).toHaveLength(4)
        expect(posts.foreignKeys).toEqual(expect.arrayContaining([
            expect.objectContaining({
                table: 'posts',
                referencedTable: 'users',
                inferred: true,
            }),
            expect.objectContaining({
                table: 'comments',
                referencedTable: 'posts',
                inferred: true,
            }),
        ]))
    })
})

describe('PostgreSQL query editor', () => {
    it('runs read batches inside a read-only transaction and keeps history', async () => {
        const results = (await post(`${base}/query`, {
            sql: 'SELECT count(*) AS total FROM orders; SELECT name FROM customers WHERE id = 1',
        })).json() as Array<{
            columns: string[]
            rows: Array<Record<string, unknown>>
            error: string | null
        }>
        const writeInRead = (await post(`${base}/query`, {
            sql: 'SELECT 1; EXPLAIN ANALYZE DELETE FROM settings',
        })).json() as Array<{
            error: string | null
        }>
        const history = (await get(`${base}/history`)).json() as Array<{
            sql: string
        }>

        expect(results[0].rows[0].total).toBe('20000')
        expect(results[1].rows[0].name).toBe('Test Customer 1')
        expect(writeInRead[1].error).toContain('read-only transaction')
        expect(history[0].sql).toContain('EXPLAIN ANALYZE DELETE')
        expect((await pgQuery('SELECT count(*)::int AS total FROM settings', [], database))[0].total).toBe(2)
    })

    it('stops read queries after the statement timeout', async () => {
        const engine = defined(context.engines.get('pg'))
        const [result] = await engine.runBatch({
            database,
            sql: 'SELECT pg_sleep(3)',
            confirmed: false,
            confirmText: undefined,
        }, 1, 100)

        expect(result.error).toContain('statement timeout')
    })

    it('splits statements with dollar quoting and comments correctly', async () => {
        const results = (await post(`${base}/query`, {
            sql: 'SELECT $$a;b$$ AS text; -- a comment; with a semicolon\nSELECT \'it\'\'s\' AS quoted /* ; */',
        })).json() as Array<{
            rows: Array<Record<string, unknown>>
        }>

        expect(results).toHaveLength(2)
        expect(results[0].rows[0].text).toBe('a;b')
        expect(results[1].rows[0].quoted).toBe('it\'s')
    })

    it('refuses statements that change the server or other sessions', async () => {
        for (const sql of [
            'GRANT SELECT ON orders TO PUBLIC',
            'ALTER SYSTEM SET work_mem = \'1GB\'',
            'CREATE ROLE intruder',
            'SET ROLE postgres',
            'SELECT pg_terminate_backend(1)',
            'SELECT pg_read_file(\'/etc/passwd\')',
            'COPY orders TO \'/tmp/orders.csv\'',
        ]) {
            const response = await post(`${base}/query`, {
                sql,
                confirmed: true,
            })

            expect(response.statusCode, sql).toBe(403)
        }
    })

    it('asks before writes and types the database name for destructive statements', async () => {
        const write = await post(`${base}/query`, {
            sql: 'UPDATE customers SET name = \'Renamed\' WHERE id = 1',
        })
        const everything = await post(`${base}/query`, {
            sql: 'DELETE FROM settings',
            confirmed: true,
        })
        const other = await post(`${base}/query`, {
            sql: `DROP DATABASE ${outside}`,
            confirmText: database,
        })

        expect(write.statusCode).toBe(409)
        expect(write.json().confirmation).toBe('click')
        expect(everything.statusCode).toBe(409)
        expect(everything.json().expected).toBe(database)
        expect(other.statusCode).toBe(403)

        const confirmed = (await post(`${base}/query`, {
            sql: 'UPDATE customers SET name = \'Renamed\' WHERE id = 1; SET search_path = audit',
            confirmed: true,
        })).json() as Array<{
            affectedRows: number | null
            error: string | null
        }>
        const after = (await post(`${base}/query`, {
            sql: 'SELECT name, current_setting(\'search_path\') AS path FROM customers WHERE id = 1',
        })).json() as Array<{
            rows: Array<Record<string, unknown>>
        }>

        expect(confirmed[0].affectedRows).toBe(1)
        expect(after[0].rows[0].name).toBe('Renamed')
        expect(after[0].rows[0].path).toBe('"$user", public')
    })
})

describe('PostgreSQL export, search and overview', () => {
    it('exports a filtered table as CSV, JSON and SQL', async () => {
        const filters = encodeURIComponent(JSON.stringify([
            {
                column: 'id',
                operator: 'lte',
                value: '4',
            },
        ]))
        const csv = await get(`${base}/tables/products/export?format=csv&filters=${filters}`)
        const json = await get(`${base}/tables/products/export?format=json&filters=${filters}`)
        const sql = await get(`${base}/tables/settings/export?format=sql`)
        const audit = await get(`${base}/tables/audit.events/export?format=sql`)

        expect(csv.body.split('\n')[0]).toBe('id,sku,title,price,price_with_vat,tags')
        expect(csv.body.split('\n')[4]).toBe('4,SKU-00004,Demo product 4,14.00,16.94,"{sale,demo}"')
        expect(JSON.parse(json.body)[0]).toEqual({
            id: 1,
            sku: 'SKU-00001',
            title: 'Demo product 1',
            price: '11.00',
            price_with_vat: '13.31',
            tags: '{demo}',
        })
        expect(sql.body).toContain('INSERT INTO "settings" ("name", "value", "payload") VALUES '
            + '(\'logo\', NULL, \'\\x89504e470d0a1a0a\');')
        expect(audit.statusCode).toBe(200)
    })

    it('exports a query result', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: `${base}/query/export?format=sql`,
            headers,
            payload: {
                sql: 'SELECT id, sku FROM products ORDER BY id LIMIT 2',
            },
        })

        expect(response.body).toBe('INSERT INTO "result" ("id", "sku") VALUES (1, \'SKU-00001\');\n'
            + 'INSERT INTO "result" ("id", "sku") VALUES (2, \'SKU-00002\');')
    })

    it('dumps the whole database with pg_dump', async () => {
        const response = await get(`${base}/export?compression=none`)

        expect(response.statusCode).toBe(200)
        expect(response.body).toContain('CREATE TABLE audit.events')
        expect(response.body).toContain('COPY public.orders')
    })

    it('searches every table of every schema', async () => {
        const hits = (await post(`${base}/search`, {
            term: 'customer42@',
        })).json() as Array<{
            table: string
            rows: unknown[]
        }>
        const exact = (await post(`${base}/search`, {
            term: 'R00000007',
            exact: true,
        })).json() as typeof hits

        expect(hits.map((hit) => hit.table)).toEqual(['customers'])
        expect(hits[0].rows.length).toBeGreaterThan(0)
        expect(exact.map((hit) => hit.table)).toEqual(['orders'])
    })

    it('fills the command palette and the server overview', async () => {
        const entries = (await get('/api/c/pg/catalog')).json() as Array<{
            database: string
            table: string
        }>
        const server = (await get('/api/c/pg/server')).json() as {
            version: string
            databases: Array<{
                name: string
            }>
        }

        expect(entries).toEqual(expect.arrayContaining([
            expect.objectContaining({
                database,
                table: 'audit.events',
            }),
        ]))
        expect(server.version).toMatch(/^17\.\d+$/)
        expect(server.databases.map((item) => item.name)).toContain(database)
        expect(server.databases.map((item) => item.name)).not.toContain('postgres')
    })
})
