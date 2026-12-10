import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headers, sqliteDirectory, testApp } from './helpers.js'

const database = 'strata_it_lite'
const other = 'strata_it_lite_other'
const created = 'strata_it_lite_created'
const copy = 'strata_it_lite_copy'
const moved = 'strata_it_lite_moved'
const base = `/api/c/lite/db/${database}`
const fixture = readFileSync(new URL('../fixtures/demo-sqlite.sql', import.meta.url), 'utf8')
const context = testApp()

type Named = {
    name: string
}

type Finding = {
    rule: string
    suggestion: {
        sql: string
    } | null
}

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

const fileOf = (name: string): string => join(sqliteDirectory, `${name}.sqlite`)

const sql = <T = Record<string, unknown>>(query: string, target = database): T[] => {
    const connection = new Database(fileOf(target), {
        readonly: true,
    })

    try {
        return connection.prepare(query).all() as T[]
    } finally {
        connection.close()
    }
}

const total = (table: string, target = database): number => Number(sql<{
    total: number
}>(`SELECT count(*) AS total FROM ${table}`, target)[0].total)

const createFrom = (name: string, script: string) => {
    const connection = new Database(fileOf(name))
    connection.pragma('journal_mode = WAL')
    connection.exec(script)
    connection.close()
}

const save = async (name: string) => {
    const response = await post(`${base}/snapshots`, {
        name,
    })
    const operation = await context.snapshots.wait(response.json().operationId)

    expect(operation.error).toBeNull()

    return ((await get(`${base}/snapshots`)).json().snapshots as Array<Named & {
        id: string
        kind: string
    }>).find((item) => item.name === name)
}

const alter = (table: string, change: Record<string, unknown>) => post(`${base}/tables/${table}/alter`, {
    change,
    confirmed: true,
    confirmText: table,
})

const column = (overrides: Record<string, unknown>) => ({
    name: 'note',
    type: 'varchar(40)',
    nullable: true,
    defaultKind: 'none',
    defaultValue: '',
    autoIncrement: false,
    comment: '',
    after: null,
    ...overrides,
})

beforeAll(() => {
    rmSync(sqliteDirectory, {
        recursive: true,
        force: true,
    })
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
    createFrom(database, fixture)
    createFrom(other, fixture)
})

afterAll(async () => {
    await context.close()
    rmSync(sqliteDirectory, {
        recursive: true,
        force: true,
    })
})

describe('SQLite browsing', () => {
    it('lists database files with tables, keys and sizes', async () => {
        const connections = (await get('/api/connections')).json() as Array<Named & {
            id: string
            engine: string
            features: Record<string, boolean>
        }>
        const databases = (await get('/api/c/lite/databases')).json() as Array<Named & {
            tables: number
            sizeBytes: number
            writable: boolean
        }>
        const tables = (await get(`${base}/tables`)).json() as Array<Named & {
            type: string
            estimatedRows: number
            autoIncrement: number | null
        }>
        const customers = (await get(`${base}/tables/customers`)).json()
        const orders = (await get(`${base}/tables/orders`)).json()
        const items = (await get(`${base}/tables/order_items`)).json()

        expect(connections.find((item) => item.id === 'lite')).toMatchObject({
            engine: 'sqlite',
            features: {
                liveQueries: false,
                structureEditing: true,
            },
        })
        expect(databases.find((item) => item.name === database)).toMatchObject({
            tables: 7,
            writable: true,
        })
        expect(tables.find((table) => table.name === 'orders')).toMatchObject({
            type: 'table',
            estimatedRows: 2000,
            autoIncrement: 2001,
        })
        expect(tables.find((table) => table.name === 'order_totals')?.type).toBe('view')
        expect(customers.primaryKey).toEqual(['id'])
        expect(customers.columns[0]).toMatchObject({
            name: 'id',
            extra: 'auto_increment',
        })
        expect(customers.columns.find((item: Named) => item.name === 'email').key).toBe('UNI')
        expect(orders.foreignKeys[0]).toMatchObject({
            columns: ['customer_id'],
            referencedTable: 'customers',
            referencedColumns: ['id'],
        })
        expect(items.primaryKey).toEqual(['order_id', 'line'])
        expect(customers.referencedBy.map((key: {
            table: string
        }) => key.table)).toEqual(['orders'])
    })

    it('pages, filters, counts and searches rows', async () => {
        const first = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
            filters: [{
                column: 'status',
                operator: 'eq',
                value: 'paid',
            }],
        })).json()
        const next = (await post(`${base}/tables/orders/rows`, {
            limit: 50,
            after: first.nextCursor,
            filters: [{
                column: 'status',
                operator: 'eq',
                value: 'paid',
            }],
        })).json()
        const count = (await post(`${base}/tables/orders/count`, {
            filters: [{
                column: 'reference',
                operator: 'startsWith',
                value: 'R0000001',
            }],
        })).json()
        const blob = (await post(`${base}/tables/settings/rows`, {
            limit: 10,
            filters: [{
                column: 'name',
                operator: 'in',
                value: ['logo'],
            }],
        })).json()
        const search = (await post(`${base}/search`, {
            term: 'customer12@example',
        })).json() as Array<{
            table: string
            rows: unknown[]
        }>

        expect(first.rows).toHaveLength(50)
        expect(first.hasMore).toBe(true)
        expect(next.rows[0].id).toBeGreaterThan(first.rows[49].id)
        expect(first.sql).toContain('"status" = \'paid\'')
        expect(count.count).toBe(10)
        expect(blob.rows[0].payload).toMatchObject({
            binary: true,
            length: 8,
        })
        expect(search.find((hit) => hit.table === 'customers')?.rows.length).toBeGreaterThan(0)
    })

    it('filters by several values and ranges and counts the values of a column', async () => {
        const count = async (filters: unknown[]) => ((await post(`${base}/tables/orders/count`, {
            filters,
        })).json() as {
            count: number
        }).count
        const expected = (where: string) => Number(sql<{
            total: number
        }>(`SELECT count(*) AS total FROM orders WHERE ${where}`)[0].total)
        const values = (await post(`${base}/tables/orders/values`, {
            column: 'status',
            filters: [{
                column: 'status',
                operator: 'notIn',
                value: ['cancelled'],
            }],
        })).json() as {
            values: Array<{
                value: string
                count: number
            }>
        }

        expect(await count([{
            column: 'status',
            operator: 'in',
            value: ['paid', 'shipped'],
        }])).toBe(expected("status IN ('paid', 'shipped')"))
        expect(await count([{
            column: 'created_at',
            operator: 'between',
            value: ['2024-02-10', '2024-02-20 23:59:59.999999'],
        }])).toBe(expected("created_at BETWEEN '2024-02-10' AND '2024-02-20 23:59:59.999999'"))
        expect(values.values).toEqual(sql<{
            status: string
            total: number
        }>(`SELECT status, count(*) AS total FROM orders WHERE status NOT IN ('cancelled')
            GROUP BY status ORDER BY total DESC, status`).map((row) => ({
            value: row.status,
            count: row.total,
        })))
    })

    it('finds the smallest and largest value of a column among the filtered rows', async () => {
        const range = async (column: string, filters: unknown[]) => post(`${base}/tables/orders/range`, {
            column,
            filters,
        })
        const filtered = await range('total', [{
            column: 'status',
            operator: 'in',
            value: ['paid'],
        }])
        const expected = sql<{
            low: number
            high: number
        }>("SELECT min(total) AS low, max(total) AS high FROM orders WHERE status = 'paid'")[0]
        const empty = await range('total', [{
            column: 'status',
            operator: 'in',
            value: ['nothing like this'],
        }])

        expect(filtered.statusCode).toBe(200)
        expect(filtered.json()).toEqual({
            min: expected.low,
            max: expected.high,
        })
        expect(empty.json()).toEqual({
            min: null,
            max: null,
        })
        expect((await range('nope', [])).statusCode).toBe(400)
    })
})

describe('SQLite editing', () => {
    it('stores uploaded files and lets the database fill in dates and times', async () => {
        const writable = new Database(fileOf(database))
        writable.exec('CREATE TABLE uploads (id INTEGER PRIMARY KEY, file BLOB, made DATETIME, day DATE, at TIME)')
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
        const [row] = sql<{
            file: Buffer
            fresh: number
        }>('SELECT file, made >= datetime(\'now\', \'localtime\', \'-1 minute\') '
            + 'AND day = date(\'now\', \'localtime\') AND at IS NOT NULL AS fresh FROM uploads')
        writable.exec('DROP TABLE uploads')
        writable.close()

        expect(preview.sql).toContain(`X'${'07'.repeat(32)}…' /* 100 bytes */, datetime('now', 'localtime'), `
            + 'date(\'now\', \'localtime\'), time(\'now\', \'localtime\'))')
        expect(inserted.statusCode, inserted.body).toBe(200)
        expect(row.file.equals(file)).toBe(true)
        expect(row.fresh).toBe(1)
    })

    it('inserts, updates and deletes rows', async () => {
        const inserted = await post(`${base}/tables/customers/mutate`, {
            action: 'insert',
            values: {
                email: 'new@example.test',
                name: 'New Customer',
                created_at: '2025-01-02 03:04:05',
            },
        })

        expect(inserted.statusCode, inserted.body).toBe(200)
        expect(inserted.json()).toMatchObject({
            affectedRows: 1,
            insertId: 401,
        })

        const updated = await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 401,
            },
            values: {
                name: 'Renamed',
            },
            expected: {
                name: 'New Customer',
            },
        })
        const stale = await post(`${base}/tables/customers/mutate`, {
            action: 'update',
            key: {
                id: 401,
            },
            values: {
                name: 'Again',
            },
            expected: {
                name: 'New Customer',
            },
        })
        const duplicate = await post(`${base}/tables/customers/mutate`, {
            action: 'insert',
            values: {
                email: 'new@example.test',
                name: 'Duplicate',
                created_at: '2025-01-02 03:04:05',
            },
        })

        expect(updated.statusCode, updated.body).toBe(200)
        expect(stale.statusCode).toBe(409)
        expect(duplicate.statusCode).toBe(400)
        expect(duplicate.json().error).toContain('UNIQUE')
        expect(sql('SELECT name, country FROM customers WHERE id = 401')).toEqual([{
            name: 'Renamed',
            country: 'CZ',
        }])

        const keys = [{
            id: 1,
        }, {
            id: 2,
        }]
        const bulk = await post(`${base}/tables/orders/update-rows`, {
            keys,
            values: {
                status: 'archived',
            },
            confirmed: true,
        })
        const trigger = total('audit_log')

        expect(bulk.json().updated).toBe(2)
        expect(trigger).toBe(2)

        const foreign = await post(`${base}/tables/customers/delete-rows`, {
            keys: [{
                id: 8,
            }],
            confirmed: true,
        })
        const cascade = await post(`${base}/tables/orders/delete-rows`, {
            keys,
            confirmed: true,
        })

        expect(foreign.statusCode).toBe(400)
        expect(foreign.json().error).toContain('FOREIGN KEY')
        expect(cascade.json().deleted).toBe(2)
        expect(total('order_items WHERE order_id IN (1, 2)')).toBe(0)
    })

    it('runs queries with the same confirmations as other engines', async () => {
        const read = (await post(`${base}/query`, {
            sql: 'SELECT count(*) AS total FROM orders; PRAGMA table_info(settings)',
        })).json()
        const write = await post(`${base}/query`, {
            sql: 'UPDATE settings SET value = \'EUR\' WHERE name = \'currency\'',
        })
        const confirmed = (await post(`${base}/query`, {
            sql: 'UPDATE settings SET value = \'EUR\' WHERE name = \'currency\'',
            confirmed: true,
        })).json()
        const everything = await post(`${base}/query`, {
            sql: 'DELETE FROM audit_log',
            confirmed: true,
        })
        const attach = await post(`${base}/query`, {
            sql: 'ATTACH DATABASE \'/tmp/x.sqlite\' AS x',
            confirmed: true,
        })
        const trigger = (await post(`${base}/query`, {
            sql: 'CREATE TRIGGER settings_touch AFTER UPDATE ON settings BEGIN SELECT 1; SELECT 2; END; SELECT 3 AS n',
            confirmed: true,
        })).json()

        expect(read[0].rows[0].total).toBe(1998)
        expect(read[1].columns).toContain('notnull')
        expect(write.statusCode).toBe(409)
        expect(confirmed[0].affectedRows).toBe(1)
        expect(everything.statusCode).toBe(409)
        expect(everything.json().confirmation).toBe('typed')
        expect(attach.statusCode).toBe(403)
        expect(trigger).toHaveLength(2)
        expect(trigger[1].rows[0].n).toBe(3)
    })

    it('generates test rows that follow foreign keys', async () => {
        const before = total('orders')
        const response = await post(`${base}/tables/orders/generate`, {
            count: 100,
            confirmed: true,
        })

        expect(response.json().inserted).toBe(100)
        expect(total('orders')).toBe(before + 100)
        expect(total('orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE c.id IS NULL')).toBe(0)
    })
})

describe('SQLite structure', () => {
    it('adds, renames, retypes and drops columns while keeping data, keys and triggers', async () => {
        const rows = total('orders')

        expect((await alter('orders', {
            operation: 'addColumn',
            column: column({}),
        })).statusCode).toBe(200)

        const renamed = await alter('orders', {
            operation: 'modifyColumn',
            original: 'note',
            column: column({
                name: 'remark',
                after: 'reference',
            }),
        })

        expect(renamed.statusCode, renamed.body).toBe(200)
        expect(renamed.json().sql ?? '').not.toContain('CREATE TABLE')

        const retyped = await alter('orders', {
            operation: 'modifyColumn',
            original: 'status',
            column: column({
                name: 'status',
                type: 'varchar(32)',
                nullable: false,
                defaultKind: 'value',
                defaultValue: 'new',
                after: 'customer_id',
            }),
        })

        expect(retyped.statusCode, retyped.body).toBe(200)

        const structure = (await get(`${base}/tables/orders`)).json()

        expect(total('orders')).toBe(rows)
        expect(structure.columns.find((item: Named) => item.name === 'status')).toMatchObject({
            columnType: 'varchar(32)',
            nullable: false,
            defaultValue: '\'new\'',
        })
        expect(structure.columns[0].extra).toBe('auto_increment')
        expect(structure.foreignKeys[0].referencedTable).toBe('customers')
        expect(structure.indexes.map((index: Named) => index.name)).toContain('orders_created_at')
        expect(sql('SELECT name FROM sqlite_schema WHERE type = \'trigger\'')).toEqual(expect.arrayContaining([{
            name: 'orders_audit',
        }]))
        expect(sql('PRAGMA foreign_key_check')).toEqual([])

        expect((await alter('orders', {
            operation: 'addIndex',
            name: 'orders_status',
            columns: ['status'],
            kind: 'index',
        })).statusCode).toBe(200)
        expect((await alter('orders', {
            operation: 'dropColumn',
            column: 'remark',
        })).statusCode).toBe(200)
        const addKey = () => alter('audit_log', {
            operation: 'addForeignKey',
            name: 'audit_order',
            columns: ['order_id'],
            referencedTable: 'orders',
            referencedColumns: ['id'],
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
        })
        const orphans = await addKey()

        expect(orphans.json().error).toBe('2 rows would break a foreign key; nothing was changed')
        expect(total('audit_log')).toBe(2)
        expect(sql('SELECT name FROM sqlite_schema WHERE name LIKE \'%strata_rebuild%\'')).toEqual([])

        await post(`${base}/query`, {
            sql: 'DELETE FROM audit_log WHERE order_id NOT IN (SELECT id FROM orders)',
            confirmed: true,
        })
        const key = await addKey()

        expect(key.statusCode, key.body).toBe(200)
        expect((await get(`${base}/tables/audit_log`)).json().foreignKeys).toHaveLength(1)
    })

    it('creates a table with an autoincrement key', async () => {
        const response = await post(`${base}/create-table`, {
            table: {
                name: 'invoices',
                columns: [
                    column({
                        name: 'id',
                        type: 'integer',
                        nullable: false,
                        autoIncrement: true,
                    }),
                    column({
                        name: 'total',
                        type: 'real',
                        nullable: false,
                        defaultKind: 'value',
                        defaultValue: '0',
                    }),
                ],
                primaryKey: ['id'],
            },
            confirmed: true,
        })
        const definition = sql<{
            sql: string
        }>('SELECT sql FROM sqlite_schema WHERE name = \'invoices\'')[0]?.sql

        expect(response.statusCode, response.body).toBe(200)
        expect(definition).toContain('"id" integer PRIMARY KEY AUTOINCREMENT')
        expect(definition).toContain('"total" real NOT NULL DEFAULT 0')
        expect((await alter('invoices', {
            operation: 'dropTable',
        })).statusCode).toBe(200)
    })

    it('copies a table with its rows', async () => {
        const copied = await alter('products', {
            operation: 'copyTable',
            name: 'products_copy',
            withData: true,
        })
        const definition = sql<{
            sql: string
        }>('SELECT sql FROM sqlite_schema WHERE name = \'products_copy\'')[0]?.sql

        expect(copied.statusCode, copied.body).toBe(200)
        expect(definition).toMatch(/^CREATE TABLE "products_copy" \(/)
        expect(definition).toContain('GENERATED ALWAYS')
        expect(total('products_copy')).toBe(total('products'))
        expect(sql('SELECT name FROM sqlite_schema WHERE type = \'index\' AND tbl_name = \'products_copy\'')).toEqual([
            {
                name: 'products_copy_sku',
            },
        ])
        expect((await alter('products_copy', {
            operation: 'dropTable',
        })).statusCode).toBe(200)
    })

    it('adds a virtual generated column at the end and reads generation expressions', async () => {
        const column = (stored: boolean) => ({
            name: 'email_domain',
            type: 'TEXT',
            nullable: true,
            defaultKind: 'none',
            defaultValue: '',
            autoIncrement: false,
            comment: '',
            after: null,
            generated: {
                expression: 'substr(email, instr(email, \'@\') + 1)',
                stored,
            },
        })
        const stored = await alter('customers', {
            operation: 'addColumn',
            column: column(true),
        })
        const added = await alter('customers', {
            operation: 'addColumn',
            column: column(false),
        })
        const check = await alter('customers', {
            operation: 'addCheck',
            name: 'customers_email',
            expression: 'email LIKE \'%@%\'',
        })
        const structure = (await get(`${base}/tables/customers`)).json() as {
            columns: Array<{
                name: string
                expression?: string
            }>
            checks: unknown[]
        }
        const products = (await get(`${base}/tables/products`)).json() as {
            columns: Array<{
                name: string
                expression?: string
            }>
        }
        const domains = sql<{
            email_domain: string
            email: string
        }>('SELECT email, email_domain FROM customers LIMIT 1')[0]

        expect(stored.statusCode).toBe(400)
        expect(added.statusCode, added.body).toBe(200)
        expect(check.statusCode).toBe(400)
        expect(structure.columns.find((item) => item.name === 'email_domain')?.expression)
            .toBe('substr(email, instr(email, \'@\') + 1)')
        expect(products.columns.find((item) => item.name === 'price_with_vat')?.expression)
            .toBe('round(price * 1.21, 2)')
        expect(structure.checks).toEqual([])
        expect(domains.email.endsWith(`@${domains.email_domain}`)).toBe(true)
        expect((await alter('customers', {
            operation: 'dropColumn',
            column: 'email_domain',
        })).statusCode).toBe(200)
    })

    it('checks, analyzes and vacuums', async () => {
        const url = `${base}/tables/products/maintenance`
        const checked = (await post(url, {
            action: 'check',
        })).json()
        const analyzed = await post(url, {
            action: 'analyze',
        })
        const vacuumed = await post(url, {
            action: 'vacuum',
            confirmed: true,
        })
        const comment = await alter('products', {
            operation: 'setTableComment',
            comment: 'x',
        })

        expect(checked).toEqual({
            sql: 'PRAGMA integrity_check("products")',
            messages: [
                {
                    level: 'info',
                    text: 'ok',
                },
            ],
        })
        expect(analyzed.statusCode, analyzed.body).toBe(200)
        expect(vacuumed.statusCode, vacuumed.body).toBe(200)
        expect(comment.statusCode).toBe(400)
    })

    it('shows the library version as variables and no server status', async () => {
        const variables = (await get('/api/c/lite/server/variables')).json() as Array<{
            name: string
            category: string | null
        }>
        const status = (await get('/api/c/lite/server/status')).json()

        expect(variables[0]).toMatchObject({
            name: 'sqlite_version',
            category: 'Library',
        })
        expect(variables.some((item) => item.category === 'Compile options')).toBe(true)
        expect(status).toEqual({
            metrics: [],
            values: [],
        })
    })

    it('lists and edits views and triggers', async () => {
        const listed = (await get(`${base}/objects`)).json() as {
            kinds: string[]
            objects: Array<Named & {
                kind: string
                table: string | null
                detail: string
            }>
        }
        const created = await post(`${base}/objects`, {
            change: {
                action: 'create',
                kind: 'view',
                sql: 'CREATE VIEW cheap_products AS SELECT id, title FROM products WHERE price < 10',
            },
            confirmed: true,
        })
        const dropped = await post(`${base}/objects`, {
            change: {
                action: 'drop',
                kind: 'view',
                key: 'cheap_products',
            },
            confirmText: 'cheap_products',
        })

        expect(listed.kinds).toEqual(['view', 'trigger'])
        expect(listed.objects.map((item) => `${item.kind}:${item.name}`)).toEqual([
            'view:order_totals',
            'trigger:orders_audit',
            'trigger:settings_touch',
        ])
        expect(listed.objects[1]).toMatchObject({
            table: 'orders',
            detail: 'AFTER UPDATE OF status',
        })
        expect(created.statusCode, created.body).toBe(200)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(sql('SELECT name FROM sqlite_schema WHERE name = \'cheap_products\'')).toEqual([])
    })

    it('creates, compares and deletes database files', async () => {
        const create = await post('/api/c/lite/databases', {
            name: created,
        })
        const outside = await post('/api/c/lite/databases', {
            name: 'not_writable',
        })

        expect(create.statusCode, create.body).toBe(200)
        expect(existsSync(fileOf(created))).toBe(true)
        expect(outside.statusCode).toBe(403)

        const diff = (await get(`/api/c/lite/diff?from=${created}&to=${database}`)).json()

        expect(diff.changes).toHaveLength(6)
        expect(diff.statements.join('\n')).toContain('CREATE TABLE customers')

        const changed = (await get(`/api/c/lite/diff?from=${other}&to=${database}`)).json()

        expect(changed.changes.map((change: {
            table: string
        }) => change.table)).toEqual(expect.arrayContaining(['orders', 'audit_log']))

        const dropped = await post(`/api/c/lite/db/${created}/drop`, {
            confirmText: created,
        })

        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(existsSync(fileOf(created))).toBe(false)
    })
})

describe('SQLite states and transfer', () => {
    it('saves, compares and restores a state as a file copy', async () => {
        const state = await save('Before cleanup')

        expect(state?.kind).toBe('manual')

        const rows = total('customers')
        await post(`${base}/tables-action`, {
            tables: ['order_items', 'audit_log'],
            action: 'truncate',
            confirmText: database,
            ignoreForeignKeys: true,
        })
        await post(`${base}/query`, {
            sql: 'UPDATE customers SET name = \'Changed\' WHERE id = 3',
            confirmed: true,
        })

        expect(total('order_items')).toBe(0)

        const comparison = (await get(`${base}/snapshots/${state?.id}/compare`)).json() as Array<{
            table: string
            savedRows: number
            currentRows: number
        }>
        const rowDiff = (await get(`${base}/snapshots/${state?.id}/compare/customers`)).json()

        expect(comparison.find((item) => item.table === 'order_items')).toMatchObject({
            currentRows: 0,
        })
        expect(rowDiff.counts.changed).toBe(1)
        expect(rowDiff.changed[0].columns).toEqual(['name'])

        const after = await save('After cleanup')
        const between = (await get(`${base}/snapshots/${state?.id}/compare?against=${after?.id}`)).json() as Array<{
            table: string
            currentRows: number
        }>
        const customersBetween = (await get(`${base}/snapshots/${state?.id}/compare/customers`
            + `?against=${after?.id}&limit=0`)).json()

        expect(between.find((item) => item.table === 'order_items')?.currentRows).toBe(0)
        expect(customersBetween.counts).toEqual({
            added: 0,
            removed: 0,
            changed: 1,
        })
        expect(customersBetween.changed).toEqual([])

        const restoring = await post(`${base}/snapshots/${state?.id}/restore`, {
            confirmText: database,
        })
        const operation = await context.snapshots.wait(restoring.json().operationId)
        const states = (await get(`${base}/snapshots`)).json().snapshots as Array<{
            kind: string
        }>

        expect(operation.error).toBeNull()
        expect(total('customers')).toBe(rows)
        expect(total('order_items')).toBeGreaterThan(0)
        expect(sql('SELECT name FROM customers WHERE id = 3')).toEqual([{
            name: 'Test Customer 3',
        }])
        expect(states.some((item) => item.kind === 'auto')).toBe(true)
    })

    it('switches the data with the git branch', async () => {
        const switchTo = async (branch: string): Promise<string> => {
            const response = await post(`${base}/branch`, {
                branch,
                confirmText: database,
            })
            expect(response.statusCode, response.body).toBe(200)
            const result = response.json()

            if (result.operationId !== null) {
                expect((await context.snapshots.wait(result.operationId)).error).toBeNull()
            }

            return result.action
        }

        const settings = total('settings')

        expect(await switchTo('master')).toBe('recorded')
        expect(await switchTo('feature')).toBe('saved')

        const deleted = await post(`${base}/query`, {
            sql: 'DELETE FROM settings',
            confirmed: true,
            confirmText: database,
        })

        expect(deleted.statusCode, deleted.body).toBe(200)

        expect(await switchTo('master')).toBe('restored')
        expect(total('settings')).toBe(settings)
        expect(await switchTo('feature')).toBe('restored')
        expect(total('settings')).toBe(0)

        const states = (await get(`${base}/snapshots`)).json().snapshots as Array<Named & {
            kind: string
        }>

        expect(states.filter((item) => item.kind === 'branch').map((item) => item.name)).toEqual(['master'])
    })

    it('exports, dumps and imports', async () => {
        const csv = await get(`${base}/tables/settings/export?format=csv`)
        const dump = await get(`${base}/export?compression=gzip`)
        const text = gunzipSync(dump.rawPayload).toString('utf8')

        expect(csv.body.split('\n')[0]).toBe('name,value,payload')
        expect(text).toContain('CREATE TABLE customers')
        expect(text).toContain('CREATE TRIGGER orders_audit')

        const replaced = await post(`${base}/replace`, {
            term: '@example.test',
            replacement: '@mysite.test',
            tables: ['customers'],
            confirmText: database,
        })

        expect(replaced.statusCode, replaced.body).toBe(200)
        expect(total('customers WHERE instr(email, \'@example.test\') > 0')).toBe(0)

        const structure = (await get(`${base}/export?compression=none&content=structure&table=orders`)).body
        const data = (await get(`${base}/export?compression=none&content=data&table=customers`)).body

        expect(structure).toMatch(/CREATE TABLE "?orders"? /)
        expect(structure).toContain('CREATE TRIGGER orders_audit')
        expect(structure).not.toMatch(/CREATE TABLE "?customers"? /)
        expect(structure).not.toMatch(/^INSERT INTO/m)
        expect(data).toContain('INSERT INTO "customers"')
        expect(data).not.toContain('CREATE')
        expect(data).not.toContain('sqlite_sequence')

        await post('/api/c/lite/databases', {
            name: created,
        })
        const imported = await post(`/api/c/lite/db/${created}/import`, dump.rawPayload, {
            'content-type': 'application/octet-stream',
            'x-strata-confirm': created,
        })

        expect(imported.statusCode, imported.body).toBe(200)
        expect(imported.json().tables).toBe(6)
        expect(total('customers', created)).toBe(total('customers'))
        expect(total('orders', created)).toBe(total('orders'))

        const loaded = await post(`${base}/tables/settings/import-csv?confirmed=1`,
            Buffer.from('name,value\nimported,yes\n'), {
                'content-type': 'application/octet-stream',
            })

        expect(loaded.statusCode, loaded.body).toBe(200)
        expect(sql('SELECT value FROM settings WHERE name = \'imported\'')).toEqual([{
            value: 'yes',
        }])
    })

    it('duplicates and renames database files', async () => {
        const duplicated = await post(`${base}/duplicate`, {
            target: copy,
        })
        const operation = await context.snapshots.wait(duplicated.json().operationId)

        expect(operation.error).toBeNull()
        expect(total('orders', copy)).toBe(total('orders'))

        const renamed = await post(`/api/c/lite/db/${copy}/rename`, {
            target: moved,
            confirmText: copy,
        })
        const taken = await post(`${base}/rename`, {
            target: other,
            confirmText: database,
        })

        expect(renamed.statusCode, renamed.body).toBe(200)
        expect(existsSync(fileOf(copy))).toBe(false)
        expect(total('orders', moved)).toBe(total('orders'))
        expect(taken.statusCode).toBe(409)
    })
})

describe('SQLite advisor', () => {
    it('finds a full scan and tries the suggested index', async () => {
        const query = 'SELECT id FROM orders WHERE reference = \'R00000010\''
        const report = (await post(`${base}/advisor`, {
            sql: query,
            analyze: true,
        })).json()
        const scan = (report.findings as Finding[]).find((finding) => finding.rule === 'full-table-scan')

        expect(report.explain[0]).toMatchObject({
            table: 'orders',
            access: 'table-scan',
        })
        expect(scan?.suggestion?.sql).toBe('CREATE INDEX "idx_orders_reference" ON "orders" ("reference");')

        const tried = await post(`${base}/advisor/try`, {
            sql: query,
            indexSql: scan?.suggestion?.sql,
        })

        expect(tried.statusCode, tried.body).toBe(200)
        expect(tried.json().report.explain[0].access).toBe('lookup')
    })

    it('measures only the time of a tried index and checks a rewritten query', async () => {
        const query = 'SELECT id FROM orders WHERE total = 12.34'
        const scan = ((await post(`${base}/advisor`, {
            sql: query,
        })).json().findings as Finding[]).find((finding) => finding.rule === 'full-table-scan')
        const tried = (await post(`${base}/advisor/try`, {
            sql: query,
            indexSql: scan?.suggestion?.sql,
            measure: true,
        })).json()

        expect(tried.measureError).toBeNull()
        expect(tried.before.examinedRows).toBeNull()
        expect(tried.after.durationMs).toBeGreaterThanOrEqual(0)

        const union = 'SELECT id, total FROM orders WHERE status = \'paid\' OR customer_id = 5'
        const rewrite = ((await post(`${base}/advisor`, {
            sql: union,
        })).json().findings as Array<Finding & {
            rewrittenSql: string | null
        }>).find((finding) => finding.rule === 'or-across-columns')?.rewrittenSql
        const checked = (await post(`${base}/advisor/check-rewrite`, {
            sql: union,
            rewrite,
        })).json()

        expect(rewrite).toBe('SELECT "id", "total" FROM "orders" WHERE "status" = \'paid\' UNION SELECT "id", "total" '
            + 'FROM "orders" WHERE "customer_id" = 5')
        expect(checked.same).toBe(true)
        expect(checked.original.rows).toBeGreaterThan(0)
    })
})

describe('SQLite query check', () => {
    it('measures the SELECTs from the history and finds the one that lost its index', async () => {
        const checkBase = `/api/c/lite/db/${other}`

        for (const statement of [
            'SELECT id, total FROM orders WHERE created_at = \'2024-02-03 00:00:00\'',
            'SELECT value FROM settings WHERE name = \'theme\'',
            'SELECT id, total FROM orders WHERE created_at = \'2024-02-04 00:00:00\'',
        ]) {
            await post(`${checkBase}/query`, {
                sql: statement,
            })
        }

        const early = await post(`${checkBase}/query-check/compare`)

        expect(early.statusCode).toBe(400)
        expect(early.json().error).toContain('before the migration first')

        const saving = await post(`${checkBase}/snapshots`, {
            name: 'Before dropping the index',
        })

        expect((await context.snapshots.wait(saving.json().operationId)).error).toBeNull()
        expect((await get(`${checkBase}/query-check`)).json().candidates).toHaveLength(2)

        const baseline = (await post(`${checkBase}/query-check/baseline`)).json()

        expect(baseline.baseline.queries).toHaveLength(2)
        expect(baseline.stateBefore.name).toBe('Before dropping the index')

        const connection = new Database(fileOf(other))
        connection.exec('DROP INDEX orders_created_at')
        connection.close()

        const compared = (await post(`${checkBase}/query-check/compare`, {
            minMs: 0,
        })).json()
        const orders = compared.report.queries.find((query: {
            sql: string
        }) => query.sql.includes('created_at'))

        expect(compared.report.regressions).toBe(1)
        expect(compared.stateBefore.name).toBe('Before dropping the index')
        expect(orders.planChanges).toEqual(['orders: index lookup → full table scan'])
        expect(orders.advice.indexSql).toContain('created_at')
        expect((await post(`${checkBase}/query-check/compare`, {
            threshold: 0.5,
        })).statusCode).toBe(400)
    })
})
