import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'

const database = 'strata_it_browse'
const blog = 'strata_it_blog'
const outside = 'outside_scope'
const context = testApp()
const base = `/api/c/it/db/${database}`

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

beforeAll(async () => {
    await createDatabase(database)
    await createDatabase(blog, 'blog')
    await dropDatabase(outside)
    await query(`CREATE DATABASE ${outside}`)
    await query(`CREATE TABLE ${outside}.notes (id INT PRIMARY KEY, body VARCHAR(20))`)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropDatabase(blog)
    await dropDatabase(outside)
})

describe('request guard', () => {
    it('rejects unknown hosts and cross-origin requests', async () => {
        const host = await context.app.inject({
            method: 'GET',
            url: '/api/connections',
            headers: {
                host: 'evil.example.com',
            },
        })
        const origin = await context.app.inject({
            method: 'GET',
            url: '/api/connections',
            headers: {
                host: 'localhost',
                origin: 'https://evil.example.com',
            },
        })
        const missingHeader = await context.app.inject({
            method: 'POST',
            url: `${base}/query`,
            headers: {
                host: 'localhost',
            },
            payload: {
                sql: 'SELECT 1',
            },
        })

        expect(host.statusCode).toBe(403)
        expect(origin.statusCode).toBe(403)
        expect(missingHeader.statusCode).toBe(403)
    })

    it('never sends the password to the browser', async () => {
        const response = await get('/api/connections')

        expect(response.statusCode).toBe(200)
        expect(response.body).not.toContain('password')
    })
})

describe('creating databases', () => {
    const created = 'strata_it_created'

    it('creates a database with the chosen collation and refuses names outside the writable list', async () => {
        await dropDatabase(created)
        const collations = (await get('/api/c/it/collations')).json()
        const response = await post('/api/c/it/databases', {
            name: created,
            collation: 'utf8mb4_czech_ci',
        })
        const again = await post('/api/c/it/databases', {
            name: created,
            collation: 'utf8mb4_czech_ci',
        })
        const outsideList = await post('/api/c/it/databases', {
            name: 'not_allowed_here',
            collation: 'utf8mb4_unicode_ci',
        })
        const badName = await post('/api/c/it/databases', {
            name: 'strata_it_x; DROP DATABASE mysql',
            collation: 'utf8mb4_unicode_ci',
        })
        const readOnly = await post('/api/c/ro/databases', {
            name: 'strata_it_ro',
            collation: 'utf8mb4_unicode_ci',
        })
        const [schema] = await query<{
            collation: string
        }>(
            'SELECT DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
            [created],
        )

        expect(collations.map((item: {
            name: string
        }) => item.name)).toContain('utf8mb4_czech_ci')
        expect(response.statusCode).toBe(200)
        expect(schema.collation).toBe('utf8mb4_czech_ci')
        expect(again.statusCode).toBe(409)
        expect(outsideList.statusCode).toBe(403)
        expect(badName.statusCode).toBe(400)
        expect(readOnly.statusCode).toBe(403)
        await dropDatabase(created)
    })
})

describe('introspection', () => {
    it('lists databases with write permissions', async () => {
        const response = await get('/api/c/it/databases')
        const databases = response.json<Array<{
            name: string
            writable: boolean
        }>>()

        expect(databases.find((item) => item.name === database)?.writable).toBe(true)
        expect(databases.find((item) => item.name === outside)?.writable).toBe(false)
        expect(databases.find((item) => item.name === 'mysql')?.writable).toBe(false)
    })

    it('describes columns, indexes and foreign keys in both directions', async () => {
        const orders = (await get(`${base}/tables/orders`)).json()
        const customers = (await get(`${base}/tables/customers`)).json()

        expect(orders.primaryKey).toEqual(['id'])
        expect(orders.foreignKeys.map((key: {
            referencedTable: string
        }) => key.referencedTable)).toEqual(['customers'])
        expect(customers.referencedBy.map((key: {
            table: string
        }) => key.table)).toContain('orders')
        expect(orders.indexes.map((index: {
            name: string
        }) => index.name)).toContain('orders_created_at')
    })

    it('infers relations from *_id columns when no foreign key exists', async () => {
        const relations = (await get(`/api/c/it/db/${blog}/relations`)).json()
        const inferred = relations.foreignKeys.filter((key: {
            inferred: boolean
        }) => key.inferred)

        expect(inferred.map((key: {
            table: string
            referencedTable: string
        }) => `${key.table}->${key.referencedTable}`)
            .sort()).toEqual(['comments->posts', 'comments->users', 'posts->users'])
    })
})

describe('browsing rows', () => {
    it('pages by primary key with a cursor', async () => {
        const first = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
        })).json()
        const second = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
            after: first.nextCursor,
        })).json()

        expect(first.rows).toHaveLength(50)
        expect(first.hasMore).toBe(true)
        expect(Number(second.rows[0].id)).toBe(Number(first.rows[49].id) + 1)
        expect(second.sql).toContain('`id` > 50')
    })

    it('filters, sorts and counts', async () => {
        const page = (await post(`${base}/tables/orders/rows`, {
            filters: [
                {
                    column: 'status',
                    operator: 'eq',
                    value: 'paid',
                },
                {
                    column: 'reference',
                    operator: 'startsWith',
                    value: 'R0000',
                },
            ],
            sort: 'total',
            direction: 'desc',
            limit: 10,
        })).json()
        const count = (await post(`${base}/tables/orders/count`, {
            filters: [
                {
                    column: 'status',
                    operator: 'eq',
                    value: 'paid',
                },
            ],
        })).json()

        expect(page.rows.every((row: {
            status: string
        }) => row.status === 'paid')).toBe(true)
        expect(Number(page.rows[0].total)).toBeGreaterThanOrEqual(Number(page.rows[9].total))
        expect(count.count).toBe(5000)
    })

    it('filters by several values and ranges and counts the values of a column', async () => {
        const count = async (filters: unknown[]) => ((await post(`${base}/tables/orders/count`, {
            filters,
        })).json() as {
            count: number
        }).count
        const expected = async (where: string) => Number((await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.orders WHERE ${where}`))[0].total)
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
            more: boolean
        }
        const grouped = await query<{
            status: string
            total: number
        }>(`SELECT status, COUNT(*) AS total FROM ${database}.orders WHERE total BETWEEN 100 AND 500
            GROUP BY status ORDER BY total DESC, status`)
        const invalid = await post(`${base}/tables/orders/count`, {
            filters: [
                {
                    column: 'total',
                    operator: 'between',
                    value: '100',
                },
            ],
        })
        const unknown = await post(`${base}/tables/orders/values`, {
            column: 'nope',
        })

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
        expect(values.more).toBe(false)
        expect(values.values).toEqual(grouped.map((row) => ({
            value: row.status,
            count: Number(row.total),
        })))
        expect(invalid.statusCode).toBe(400)
        expect(unknown.statusCode).toBe(400)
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
        const expected = await query<{
            low: string
            high: string
        }>(`SELECT CAST(MIN(total) AS CHAR) AS low, CAST(MAX(total) AS CHAR) AS high FROM ${database}.orders
            WHERE status = 'paid'`)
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
            min: expected[0].low,
            max: expected[0].high,
        })
        expect(empty.json()).toEqual({
            min: null,
            max: null,
        })
        expect(unknown.statusCode).toBe(400)
    })

    it('rejects unknown columns', async () => {
        const response = await post(`${base}/tables/orders/rows`, {
            filters: [
                {
                    column: 'id` = 1 OR 1=1 -- ',
                    operator: 'eq',
                    value: '1',
                },
            ],
        })

        expect(response.statusCode).toBe(400)
    })

    it('counts rows referencing a row', async () => {
        const references = (await post(`${base}/tables/customers/references`, {
            row: {
                id: 8,
            },
        })).json()

        expect(references.find((item: {
            table: string
        }) => item.table === 'orders').count).toBe(4)
    })

    it('shows binary values as a preview', async () => {
        const page = (await post(`${base}/tables/settings/rows`, {})).json()
        const logo = page.rows.find((row: {
            name: string
        }) => row.name === 'logo')

        expect(logo.payload).toEqual({
            binary: true,
            length: 8,
            hex: '89504e470d0a1a0a',
        })
    })
})

describe('editing rows', () => {
    it('lists the values of enum and set columns', async () => {
        await query(`CREATE TABLE ${database}.flags (id INT PRIMARY KEY, `
            + 'status ENUM(\'new\', \'it\'\'s done\'), tags SET(\'a\', \'b c\'), active TINYINT(1))')
        const structure = (await get(`${base}/tables/flags`)).json() as {
            columns: Array<{
                name: string
                options?: string[]
            }>
        }

        expect(structure.columns.map((column) => [column.name, column.options])).toEqual([
            ['id', undefined],
            ['status', ['new', 'it\'s done']],
            ['tags', ['a', 'b c']],
            ['active', undefined],
        ])
    })

    it('hashes a value before it is written and rejects unknown functions', async () => {
        const hashed = await post('/api/value-function', {
            function: 'bcrypt',
            value: 'secret',
        })
        const unknown = await post('/api/value-function', {
            function: 'crc32',
            value: 'secret',
        })

        expect(hashed.statusCode).toBe(200)
        expect(hashed.json().value).toMatch(/^\$2y\$12\$/)
        expect(unknown.statusCode).toBe(400)
        expect(unknown.json().error).toBe('Unknown function')
    })

    it('updates one row by primary key and shows the SQL first', async () => {
        const preview = (await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                name: 'Renamed Customer',
            },
            preview: true,
        })).json()
        const result = (await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                name: 'Renamed Customer',
            },
        })).json()
        const [row] = await query<{
            name: string
        }>(`SELECT name FROM ${database}.customers WHERE id = 1`)

        expect(preview.sql).toBe(`UPDATE \`${database}\`.\`customers\` SET \`name\` = 'Renamed Customer'`
            + ' WHERE `id` = 1 LIMIT 1')
        expect(result.affectedRows).toBe(1)
        expect(row.name).toBe('Renamed Customer')
    })

    it('edits a single cell only when it still has the value it was loaded with', async () => {
        const edit = (value: string, expected: string) => post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 2,
            },
            values: {
                country: value,
            },
            expected: {
                country: expected,
            },
        })
        const [before] = await query<{
            country: string
        }>(`SELECT country FROM ${database}.customers WHERE id = 2`)
        const saved = await edit('PL', before.country)
        const stale = await edit('HU', before.country)
        const nullable = await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 2,
            },
            values: {
                phone: null,
            },
            expected: {
                phone: '+420 000 000002',
            },
        })
        const [after] = await query<{
            country: string
            phone: string | null
        }>(`SELECT country, phone FROM ${database}.customers WHERE id = 2`)

        expect(saved.statusCode).toBe(200)
        expect(saved.json().sql).toContain('AND `country` <=> ')
        expect(stale.statusCode).toBe(409)
        expect(nullable.statusCode).toBe(200)
        expect(after).toEqual({
            country: 'PL',
            phone: null,
        })
    })

    it('inserts and deletes rows', async () => {
        const inserted = (await post(`${base}/tables/products/mutate`, {
            action: 'insert',
            values: {
                sku: 'SKU-NEW',
                title: 'New product',
                price: '5.00',
            },
        })).json()
        const deleted = (await post(`${base}/tables/products/mutate`, {
            action: 'delete',
            key: {
                id: inserted.insertId,
            },
        })).json()

        expect(inserted.insertId).toBeGreaterThan(200)
        expect(deleted.affectedRows).toBe(1)
    })

    it('stores uploaded files and lets the database fill in dates and times', async () => {
        await query(`CREATE TABLE ${database}.uploads (id INT AUTO_INCREMENT PRIMARY KEY, file BLOB, `
            + 'made DATETIME, day DATE, at TIME)')
        const file = Buffer.alloc(100, 7)
        const payload = {
            action: 'insert',
            values: {
                file: {
                    base64: file.toString('base64'),
                },
            },
            functions: {
                made: 'now',
                day: 'currentDate',
                at: 'currentTime',
            },
        }
        const preview = (await post(`${base}/tables/uploads/mutate`, {
            ...payload,
            preview: true,
        })).json()
        const inserted = (await post(`${base}/tables/uploads/mutate`, payload)).json()
        const unknown = await post(`${base}/tables/uploads/mutate`, {
            ...payload,
            functions: {
                made: 'SLEEP(1)',
            },
        })
        const [row] = await query<{
            file: Buffer
            fresh: number
        }>('SELECT file, made >= NOW() - INTERVAL 1 MINUTE AND day = CURDATE() AND at IS NOT NULL AS fresh '
            + `FROM ${database}.uploads WHERE id = ${Number(inserted.insertId)}`)
        await query(`DROP TABLE ${database}.uploads`)

        expect(preview.sql).toBe(`INSERT INTO \`${database}\`.\`uploads\` (\`file\`, \`made\`, \`day\`, \`at\`) `
            + `VALUES (X'${'07'.repeat(32)}…' /* 100 bytes */, NOW(), CURDATE(), CURTIME())`)
        expect(unknown.statusCode).toBe(400)
        expect(unknown.json().error).toBe('Unknown database function SLEEP(1)')
        expect(row.file.equals(file)).toBe(true)
        expect(Number(row.fresh)).toBe(1)
    })

    it('refuses writes to generated columns and to databases outside the writable list', async () => {
        const generated = await post(`${base}/tables/products/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                price_with_vat: '1',
            },
        })
        const outsideWrite = await post(`/api/c/it/db/${outside}/tables/notes/mutate`, {
            action: 'insert',
            values: {
                id: 1,
                body: 'x',
            },
        })
        const readOnly = await post(`/api/c/ro/db/${database}/tables/products/mutate`, {
            action: 'delete',
            key: {
                id: 1,
            },
        })

        expect(generated.statusCode).toBe(400)
        expect(outsideWrite.statusCode).toBe(403)
        expect(readOnly.statusCode).toBe(403)
    })
})

describe('query editor', () => {
    it('runs reads and records history', async () => {
        const results = (await post(`${base}/query`, {
            sql: 'SELECT COUNT(*) AS total FROM orders; SELECT 1 AS one',
        })).json()
        const history = (await get(`${base}/history`)).json()

        expect(results).toHaveLength(2)
        expect(results[0].rows[0].total).toBe('20000')
        expect(history[0].sql).toContain('SELECT COUNT(*)')
    })

    it('caps large results', async () => {
        const [result] = (await post(`${base}/query`, {
            sql: 'SELECT * FROM order_items',
        })).json()

        expect(result.rows).toHaveLength(1000)
        expect(result.rowCount).toBe(40000)
        expect(result.truncated).toBe(true)
    })

    it('asks before writes and requires the database name for destructive statements', async () => {
        const write = await post(`${base}/query`, {
            sql: 'UPDATE orders SET status = \'paid\' WHERE id = 1',
        })
        const confirmedWrite = await post(`${base}/query`, {
            sql: 'UPDATE orders SET status = \'paid\' WHERE id = 1',
            confirmed: true,
        })
        const unbounded = await post(`${base}/query`, {
            sql: 'DELETE FROM audit_log',
            confirmed: true,
        })
        const typed = await post(`${base}/query`, {
            sql: 'DELETE FROM audit_log',
            confirmText: database,
        })

        expect(write.statusCode).toBe(409)
        expect(write.json().confirmation).toBe('click')
        expect(confirmedWrite.statusCode).toBe(200)
        expect(unbounded.statusCode).toBe(409)
        expect(unbounded.json().confirmation).toBe('typed')
        expect(typed.statusCode).toBe(200)
    })

    it('blocks writes to other databases, read-only connections and server administration', async () => {
        const crossDatabase = await post(`${base}/query`, {
            sql: `INSERT INTO ${outside}.notes VALUES (2, 'x')`,
            confirmed: true,
        })
        const readOnly = await post(`/api/c/ro/db/${database}/query`, {
            sql: 'TRUNCATE TABLE audit_log',
            confirmText: database,
        })
        const ddlInReadOnlyDatabase = await post(`/api/c/it/db/${outside}/query`, {
            sql: 'DROP TABLE notes',
            confirmText: outside,
        })
        const grant = await post(`${base}/query`, {
            sql: 'GRANT ALL ON *.* TO someone',
            confirmText: database,
        })
        const use = await post(`${base}/query`, {
            sql: `USE ${outside}`,
        })
        const [notes] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${outside}.notes`)

        expect(crossDatabase.statusCode).toBe(403)
        expect(readOnly.statusCode).toBe(403)
        expect(ddlInReadOnlyDatabase.statusCode).toBe(403)
        expect(grant.statusCode).toBe(403)
        expect(use.statusCode).toBe(403)
        expect(Number(notes.total)).toBe(0)
    })

    it('runs reads on read-only connections inside a read-only transaction', async () => {
        const [result] = (await post(`/api/c/ro/db/${database}/query`, {
            sql: 'SELECT @@in_transaction AS tx',
        })).json()

        expect(result.rows[0]).toEqual({
            tx: '1',
        })
    })
})

describe('search across tables', () => {
    it('finds a value in every table', async () => {
        const hits = (await post(`${base}/search`, {
            term: 'customer42@',
        })).json()

        expect(hits.map((hit: {
            table: string
        }) => hit.table)).toEqual(['customers'])
        expect(hits[0].rows[0].email).toBe('customer42@example.test')
    })

    it('finds exact numbers', async () => {
        const hits = (await post(`${base}/search`, {
            term: '4999',
            exact: true,
        })).json()

        expect(hits.map((hit: {
            table: string
        }) => hit.table)).toContain('customers')
    })
})
