import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgDatabases, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_write'
const created = 'strata_it_pg_created'
const restored = 'strata_it_pg_restored'
const collatedDb = 'strata_it_pg_collated'
const pulled = 'strata_it_pg_pulled'
const context = testApp()
const base = `/api/c/pg/db/${database}`

const post = (url: string, payload: unknown = {}, extraHeaders: Record<string, string> = {}) => context.app.inject({
    method: 'POST',
    url,
    headers: {
        ...headers,
        ...extraHeaders,
    },
    payload: payload as Record<string, unknown>,
})

const get = (url: string) => context.app.inject({
    method: 'GET',
    url,
    headers,
})

const upload = (url: string, body: Buffer | string, extraHeaders: Record<string, string> = {}) => post(url,
    Buffer.from(body), {
        'content-type': 'application/octet-stream',
        ...extraHeaders,
    })

const importSql = (target: string, body: Buffer | string) => upload(`/api/c/pg/db/${target}/import`, body, {
    'x-strata-confirm': target,
})

const count = async (sql: string, target = database): Promise<number> =>
    Number((await pgQuery<{
        total: string
    }>(`SELECT count(*) AS total FROM ${sql}`, [], target))[0].total)

type Page = {
    rows: Array<Record<string, unknown>>
}

beforeAll(async () => {
    await createPgDatabase(database)

    for (const name of [created, collatedDb, restored, pulled]) {
        await dropPgDatabase(name)
    }
}, 120000)

afterAll(async () => {
    await context.close()

    for (const name of [database, created, collatedDb, restored, pulled]) {
        await dropPgDatabase(name)
    }
})

describe('PostgreSQL row editing', () => {
    it('inserts a row and returns the generated identity', async () => {
        const response = await post(`${base}/tables/customers/mutate`, {
            action: 'insert',
            values: {
                email: 'new@example.test',
                name: 'New Customer',
                created_at: '2025-01-02 03:04:05',
                preferences: '{"language": "en"}',
            },
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json()).toMatchObject({
            affectedRows: 1,
            insertId: 5001,
        })
        expect(response.json().sql).toContain('INSERT INTO "public"."customers"')
        expect(await pgQuery('SELECT country, preferences FROM customers WHERE id = 5001', [], database)).toEqual([
            {
                country: 'CZ',
                preferences: {
                    language: 'en',
                },
            },
        ])
    })

    it('stores uploaded files and lets the database fill in dates and times', async () => {
        await pgQuery('CREATE TABLE uploads (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, file bytea, '
            + 'made timestamp, day date, at time)', [], database)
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
        const inserted = await post(`${base}/tables/uploads/mutate`, payload)
        const updated = await post(`${base}/tables/uploads/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                file: null,
            },
            functions: {
                day: 'currentDate',
            },
        })
        const [row] = await pgQuery<{
            file: Buffer | null
            fresh: boolean
        }>('SELECT file, made >= now() - interval \'1 minute\' AND day = CURRENT_DATE AND at IS NOT NULL AS fresh '
            + 'FROM uploads WHERE id = 1', [], database)
        await pgQuery('DROP TABLE uploads', [], database)

        expect(preview.sql).toBe('INSERT INTO "public"."uploads" ("file", "made", "day", "at") '
            + `VALUES ('\\x${'07'.repeat(32)}…'::bytea /* 100 bytes */, now(), CURRENT_DATE, LOCALTIME) RETURNING "id"`)
        expect(inserted.statusCode, inserted.body).toBe(200)
        expect(updated.statusCode, updated.body).toBe(200)
        expect(row).toEqual({
            file: null,
            fresh: true,
        })
    })

    it('previews a change with literal values', async () => {
        const response = await post(`${base}/tables/settings/mutate`, {
            action: 'update',
            preview: true,
            key: {
                name: 'currency',
            },
            values: {
                value: 'it\'s EUR',
            },
        })

        expect(response.json().sql).toBe('UPDATE "public"."settings" SET "value" = \'it\'\'s EUR\' WHERE "name" = '
            + '\'currency\'')
    })

    it('edits arrays, JSON and timestamps exactly as they were read', async () => {
        const [product] = ((await post(`${base}/tables/products/rows`, {
            limit: 1,
            after: [3],
        })).json() as Page).rows
        const [customer] = ((await post(`${base}/tables/customers/rows`, {
            limit: 1,
            after: [4],
        })).json() as Page).rows
        const tags = await post(`${base}/tables/products/mutate`, {
            action: 'update',
            key: {
                id: 4,
            },
            values: {
                tags: '{sale,demo,new}',
            },
            expected: {
                tags: product.tags,
            },
        })
        const json = await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 5,
            },
            values: {
                preferences: '{"language": "de"}',
                created_at: '2024-01-01 00:05:30',
            },
            expected: {
                preferences: customer.preferences,
                created_at: customer.created_at,
            },
        })

        expect(tags.statusCode, tags.body).toBe(200)
        expect(json.statusCode, json.body).toBe(200)
        expect(await pgQuery('SELECT tags FROM products WHERE id = 4', [], database)).toEqual([
            {
                tags: ['sale', 'demo', 'new'],
            },
        ])
    })

    it('refuses a change when the row was changed meanwhile', async () => {
        await pgQuery('UPDATE settings SET value = \'USD\' WHERE name = \'currency\'', [], database)
        const response = await post(`${base}/tables/settings/mutate`, {
            action: 'update',
            key: {
                name: 'currency',
            },
            values: {
                value: 'EUR',
            },
            expected: {
                value: 'CZK',
            },
        })

        expect(response.statusCode).toBe(409)
        expect(response.json().error).toContain('changed or deleted')
        expect(await pgQuery('SELECT value FROM settings WHERE name = \'currency\'', [], database)).toEqual([
            {
                value: 'USD',
            },
        ])
    })

    it('rejects generated columns and reports constraint errors', async () => {
        const generated = await post(`${base}/tables/products/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                price_with_vat: '1.00',
            },
        })
        const constraint = await post(`${base}/tables/orders/mutate`, {
            action: 'update',
            key: {
                id: 1,
            },
            values: {
                customer_id: 999999,
            },
        })

        expect(generated.statusCode).toBe(400)
        expect(generated.json().error).toContain('generated')
        expect(constraint.statusCode).toBe(400)
        expect(constraint.json().error).toContain('violates foreign key constraint')
    })

    it('fires triggers of edited rows in another schema', async () => {
        const response = await post(`${base}/tables/orders/mutate`, {
            action: 'update',
            key: {
                id: 2,
            },
            values: {
                status: 'cancelled',
            },
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(await count('audit.events WHERE order_id = 2')).toBe(1)
    })

    it('inserts and deletes a row with a composite key', async () => {
        const insert = await post(`${base}/tables/order_items/mutate`, {
            action: 'insert',
            values: {
                order_id: 3,
                line: 3,
                product_id: 1,
                quantity: 1,
                unit_price: '9.90',
            },
        })
        const remove = await post(`${base}/tables/order_items/mutate`, {
            action: 'delete',
            key: {
                order_id: 3,
                line: 3,
            },
        })

        expect(insert.statusCode, insert.body).toBe(200)
        expect(insert.json().insertId).toBeNull()
        expect(remove.json().affectedRows).toBe(1)
        expect(await count('order_items WHERE order_id = 3')).toBe(2)
    })

    it('sets one value in selected rows in one transaction after confirmation', async () => {
        const keys = [
            {
                id: 12,
            },
            {
                id: 13,
            },
        ]
        const request = {
            keys,
            values: {
                status: 'archived',
            },
        }
        const preview = await post(`${base}/tables/orders/update-rows`, {
            ...request,
            preview: true,
        })
        const unconfirmed = await post(`${base}/tables/orders/update-rows`, request)
        const updated = await post(`${base}/tables/orders/update-rows`, {
            ...request,
            confirmed: true,
        })

        expect(preview.json().statements).toEqual([
            'UPDATE "public"."orders" SET "status" = \'archived\' WHERE "id" = 12',
            'UPDATE "public"."orders" SET "status" = \'archived\' WHERE "id" = 13',
        ])
        expect(unconfirmed.statusCode).toBe(409)
        expect(updated.json().updated).toBe(2)
        expect(await count('orders WHERE id IN (12, 13) AND status = \'archived\'')).toBe(2)
    })

    it('deletes selected rows in one transaction after confirmation', async () => {
        const keys = [
            {
                id: 10,
            },
            {
                id: 11,
            },
        ]
        const preview = await post(`${base}/tables/orders/delete-rows`, {
            keys,
            preview: true,
        })
        const unconfirmed = await post(`${base}/tables/orders/delete-rows`, {
            keys,
        })
        const deleted = await post(`${base}/tables/orders/delete-rows`, {
            keys,
            confirmed: true,
        })
        const blocked = await post(`${base}/tables/customers/delete-rows`, {
            keys: [
                {
                    id: 5000,
                },
                {
                    id: 8,
                },
            ],
            confirmed: true,
        })

        expect(preview.json().statements).toEqual([
            'DELETE FROM "public"."orders" WHERE "id" = 10',
            'DELETE FROM "public"."orders" WHERE "id" = 11',
        ])
        expect(unconfirmed.statusCode).toBe(409)
        expect(deleted.json().deleted).toBe(2)
        expect(await count('order_items WHERE order_id IN (10, 11)')).toBe(0)
        expect(blocked.statusCode).toBe(400)
        expect(blocked.json().error).toContain('violates foreign key constraint')
        expect(await count('customers WHERE id IN (5000, 8)')).toBe(2)
    })
})

describe('PostgreSQL tables and databases', () => {
    it('empties tables together with the tables that reference them', async () => {
        const alone = await post(`${base}/tables-action`, {
            tables: ['orders'],
            action: 'truncate',
            confirmText: 'orders',
        })
        const preview = await post(`${base}/tables-action`, {
            tables: ['orders', 'order_items', 'audit.events'],
            action: 'truncate',
            preview: true,
        })
        const cascadePreview = await post(`${base}/tables-action`, {
            tables: ['orders'],
            action: 'truncate',
            ignoreForeignKeys: true,
            preview: true,
        })
        const dropPreview = await post(`${base}/tables-action`, {
            tables: ['orders'],
            action: 'drop',
            ignoreForeignKeys: true,
            preview: true,
        })
        const emptied = await post(`${base}/tables-action`, {
            tables: ['orders'],
            action: 'truncate',
            ignoreForeignKeys: true,
            confirmText: 'orders',
        })

        expect(alone.statusCode).toBe(400)
        expect(alone.json().error).toContain('cannot truncate a table referenced in a foreign key constraint')
        expect(preview.json()).toEqual({
            statements: [
                'TRUNCATE TABLE "public"."orders", "public"."order_items", "audit"."events" RESTART IDENTITY',
            ],
            tables: ['orders', 'order_items', 'audit.events'],
            cascaded: [],
        })
        expect(cascadePreview.json()).toEqual({
            statements: ['TRUNCATE TABLE "public"."orders" RESTART IDENTITY CASCADE'],
            tables: ['orders'],
            cascaded: ['audit.events', 'order_items'],
        })
        expect(dropPreview.json()).toMatchObject({
            statements: ['DROP TABLE "public"."orders" CASCADE'],
            cascaded: [
                'foreign key events_order_id_fkey on audit.events',
                'foreign key order_items_order_id_fkey on order_items',
                'view paid_orders',
            ],
        })
        expect(emptied.statusCode, emptied.body).toBe(200)
        expect(await count('orders')).toBe(0)
        expect(await count('order_items')).toBe(0)
        expect(await count('audit.events')).toBe(0)
        expect(await count('customers')).toBe(5001)
    })

    it('deletes views and tables', async () => {
        const view = await post(`${base}/tables-action`, {
            tables: ['paid_orders'],
            action: 'truncate',
            preview: true,
        })
        const dropped = await post(`${base}/tables-action`, {
            tables: ['paid_orders', 'settings'],
            action: 'drop',
            confirmText: database,
        })
        const tables = (await get(`${base}/tables`)).json() as Array<{
            name: string
        }>

        expect(view.statusCode).toBe(400)
        expect(dropped.json().statements).toEqual([
            'DROP VIEW "public"."paid_orders"',
            'DROP TABLE "public"."settings"',
        ])
        expect(tables.map((table) => table.name)).not.toContain('settings')
        expect(tables.map((table) => table.name)).not.toContain('paid_orders')
    })

    it('creates a database and refuses reserved or existing names', async () => {
        const response = await post('/api/c/pg/databases', {
            name: created,
        })
        const again = await post('/api/c/pg/databases', {
            name: created,
        })
        const reserved = await post('/api/c/pg/databases', {
            name: 'template1',
        })
        const outside = await post('/api/c/pg/databases', {
            name: 'outside_scope_db',
        })
        const collations = (await get('/api/c/pg/collations')).json() as Array<{
            name: string
            charset: string
            isDefault: boolean
        }>
        const collated = await post('/api/c/pg/databases', {
            name: collatedDb,
            collation: 'cs-CZ-x-icu',
        })
        const unknown = await post('/api/c/pg/databases', {
            name: 'strata_it_pg_unknown',
            collation: 'utf8mb4_unicode_ci',
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(await pgDatabases(created)).toEqual([created])
        expect(collated.statusCode, collated.body).toBe(200)
        expect(await pgQuery('SELECT datlocprovider AS provider, coalesce(to_jsonb(d) ->> \'datlocale\', '
            + 'to_jsonb(d) ->> \'daticulocale\') AS locale FROM pg_database d WHERE datname = $1', [collatedDb]))
            .toEqual([
                {
                    provider: 'i',
                    locale: 'cs-CZ',
                },
            ])
        expect(unknown.statusCode).toBe(400)
        expect(collations.filter((item) => item.isDefault)).toHaveLength(1)
        expect(collations.find((item) => item.name === 'cs-CZ-x-icu')?.charset).toBe('icu')
        expect(again.statusCode).toBe(409)
        expect(reserved.statusCode).toBe(400)
        expect(outside.statusCode).toBe(403)
    })

    it('refuses to delete a database while another application is connected', async () => {
        const other = new pg.Client({
            host: pgHost,
            user: 'postgres',
            password: '',
            database: created,
            application_name: 'billing-worker',
        })
        await other.connect()

        try {
            const response = await post(`/api/c/pg/db/${created}/drop`, {
                confirmText: created,
            })

            expect(response.statusCode).toBe(409)
            expect(response.json().error).toContain('billing-worker')
            expect(response.json().error).toContain('without other connections')
        } finally {
            await other.end()
        }

        const preview = await post(`/api/c/pg/db/${created}/drop`, {
            preview: true,
        })
        const dropped = await post(`/api/c/pg/db/${created}/drop`, {
            confirmText: created,
        })

        expect(preview.json().sql).toBe(`DROP DATABASE "${created}"`)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(await pgDatabases(created)).toEqual([])
    })
})

describe('PostgreSQL import', () => {
    it('imports SQL with functions, COPY data and compression in one transaction', async () => {
        const script = [
            '\\restrict abc123',
            'CREATE TABLE notes (id integer PRIMARY KEY, body text);',
            'CREATE FUNCTION shout(value text) RETURNS text LANGUAGE sql',
            'AS $body$ SELECT upper(value) || \'; !\' $body$;',
            '-- a comment with \\! inside',
            '/* block \\connect */ INSERT INTO notes VALUES (1, E\'it\\\'s \\\\ fine\');',
            'COPY public.notes (id, body) FROM stdin;',
            '2\tline with \\\\ backslash',
            '3\t\\N',
            '\\.',
            'SELECT shout(\'done\');',
            '\\unrestrict abc123',
            '',
        ].join('\n')
        const plain = await importSql(database, script)
        const compressed = await importSql(database, gzipSync(Buffer.from(
            'INSERT INTO notes VALUES (4, \'gzip\');\n',
        )))

        expect(plain.statusCode, plain.body).toBe(200)
        expect(plain.json().tables).toBe(1)
        expect(compressed.statusCode, compressed.body).toBe(200)
        expect(await pgQuery('SELECT id, body FROM notes ORDER BY id', [], database)).toEqual([
            {
                id: 1,
                body: 'it\'s \\ fine',
            },
            {
                id: 2,
                body: 'line with \\ backslash',
            },
            {
                id: 3,
                body: null,
            },
            {
                id: 4,
                body: 'gzip',
            },
        ])
    })

    it('anonymizes recognised personal data right after an import', async () => {
        const response = await upload(`/api/c/pg/db/${database}/import`, [
            'CREATE TABLE people (id int PRIMARY KEY, email varchar(190), full_name varchar(120), note text);',
            'INSERT INTO people VALUES (1, \'jan.novak@example.com\', \'Jan Novak\', \'keep\');',
            '',
        ].join('\n'), {
            'x-strata-confirm': database,
            'x-strata-anonymize': '1',
        })
        const [row] = await pgQuery<{
            email: string
            full_name: string
            note: string
        }>('SELECT email, full_name, note FROM people', [], database)

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().anonymized.columns.map((item: {
            column: string
        }) => item.column)).toEqual(expect.arrayContaining(['email', 'full_name']))
        expect(row.email).not.toBe('jan.novak@example.com')
        expect(row.full_name).not.toBe('Jan Novak')
        expect(row.note).toBe('keep')
    })

    it('refuses psql commands, file access and rolls back failed imports', async () => {
        const shell = await importSql(database, 'CREATE TABLE leaked (id int);\n\\! id\n')
        const connect = await importSql(database, '\\connect postgres\nSELECT 1;\n')
        const program = await importSql(database, 'COPY notes FROM PROGRAM \'id\';\n')
        const file = await importSql(database, 'COPY notes FROM \'/etc/passwd\';\n')
        const failing = await importSql(database, 'CREATE TABLE partial (id int);\nSELECT * FROM missing_table;\n')
        const large = await importSql(database, `SELECT * FROM missing_table;\n${'SELECT 1;\n'.repeat(600000)}`)
        const tables = (await get(`${base}/tables`)).json() as Array<{
            name: string
        }>

        expect(shell.statusCode).toBe(400)
        expect(shell.json().error).toContain('psql command \\!')
        expect(connect.json().error).toContain('switches databases')
        expect(program.json().error).toContain('COPY only with FROM stdin')
        expect(file.json().error).toContain('COPY only with FROM stdin')
        expect(failing.statusCode).toBe(400)
        expect(failing.json().error).toContain('nothing was changed')
        expect(failing.json().error).toContain('missing_table')
        expect(large.statusCode, large.body).toBe(400)
        expect(large.json().error).toContain('missing_table')
        expect(tables.map((table) => table.name)).not.toContain('leaked')
        expect(tables.map((table) => table.name)).not.toContain('partial')
    })

    it('restores a pg_dump export into an empty database', async () => {
        const dump = await get(`${base}/export?compression=gzip`)
        await post('/api/c/pg/databases', {
            name: restored,
        })
        const response = await importSql(restored, dump.rawPayload)

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().tables).toBeGreaterThanOrEqual(6)
        expect(await count('customers', restored)).toBe(5001)
        expect(await count('audit.events', restored)).toBe(0)
        expect(await count('notes', restored)).toBe(4)
    })

    it('exports only the structure or only the rows of chosen tables', async () => {
        const structure = await get(`${base}/export?compression=none&content=structure&table=audit.events`)
        const data = await get(`${base}/export?compression=none&content=data&table=notes`)

        expect(structure.statusCode, structure.body).toBe(200)
        expect(structure.body).toContain('CREATE TABLE audit.events')
        expect(structure.body).not.toContain('CREATE TABLE public.customers')
        expect(structure.body).not.toMatch(/^COPY /m)
        expect(data.body).toMatch(/^COPY public\.notes /m)
        expect(data.body).not.toContain('CREATE TABLE')
        expect(data.body).not.toContain('public.customers')
    })

    it('imports CSV rows into a table and keeps nothing from a broken file', async () => {
        const csv = 'sku,title,price,tags\nCSV-1,"Imported, quoted",12.50,"{csv,demo}"\nCSV-2,Plain,7,{}\n'
        const response = await upload(`${base}/tables/products/import-csv?confirmed=1`, csv)
        const generated = await upload(`${base}/tables/products/import-csv?confirmed=1`,
            'sku,price_with_vat\nCSV-3,1\n')
        const broken = await upload(`${base}/tables/products/import-csv?confirmed=1`,
            'sku,title,price\nCSV-4,Fine,1\nCSV-5,Short\n')

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().inserted).toBe(2)
        expect(await pgQuery('SELECT title, price_with_vat, tags FROM products WHERE sku = \'CSV-1\'', [], database))
            .toEqual([
                {
                    title: 'Imported, quoted',
                    price_with_vat: '15.13',
                    tags: ['csv', 'demo'],
                },
            ])
        expect(generated.statusCode).toBe(400)
        expect(broken.statusCode).toBe(400)
        expect(await count('products WHERE sku IN (\'CSV-4\', \'CSV-5\')')).toBe(0)
    })

    it('replaces a database with a copy of another one', async () => {
        await pgQuery(`CREATE DATABASE ${pulled}`)
        await pgQuery('CREATE TABLE leftover (id int PRIMARY KEY)', [], pulled)
        const started = await post(`/api/c/pg/db/${pulled}/pull`, {
            source: 'pg',
            sourceDatabase: database,
            confirmText: pulled,
            importId: 'pg-pull-test',
        })
        let state: Record<string, unknown> = {}

        while (state.state === undefined || state.state === 'running') {
            await new Promise((resolve) => setTimeout(resolve, 50))
            state = (await get('/api/imports/pg-pull-test')).json()
        }

        expect(started.statusCode, started.body).toBe(200)
        expect(state.state, JSON.stringify(state)).toBe('done')
        const tables = await pgQuery<{
            name: string
        }>('SELECT tablename AS name FROM pg_tables WHERE schemaname = \'public\' ORDER BY 1', [], pulled)

        expect(tables.map((row) => row.name)).not.toContain('leftover')
        expect(await count('customers', pulled)).toBe(await count('customers'))
    })
})
