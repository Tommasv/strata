import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_structure'
const context = testApp()
const base = `/api/c/pg/db/${database}`

type Structure = {
    columns: Array<{
        name: string
        columnType: string
        nullable: boolean
        defaultValue: string | null
        extra: string
        comment: string
        expression?: string
    }>
    checks: Array<{
        name: string
        expression: string
    }>
    indexes: Array<{
        name: string
        unique: boolean
        primary: boolean
    }>
    foreignKeys: Array<{
        name: string
        referencedTable: string
    }>
}

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const structureOf = async (table: string): Promise<Structure> => {
    const response = await context.app.inject({
        method: 'GET',
        url: `${base}/tables/${table}`,
        headers,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

const alter = (table: string, change: Record<string, unknown>, extra: Record<string, unknown> = {
    confirmed: true,
}) => post(`${base}/tables/${table}/alter`, {
    change,
    ...extra,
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

beforeAll(async () => {
    await createPgDatabase(database)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropPgDatabase(database)
})

describe('PostgreSQL structure editing', () => {
    it('adds a column with a default and a comment after showing the SQL', async () => {
        const change = {
            operation: 'addColumn',
            column: column({
                defaultKind: 'value',
                defaultValue: 'it\'s new',
                nullable: false,
                comment: 'Internal note',
            }),
        }
        const preview = await alter('products', change, {
            preview: true,
        })
        const unconfirmed = await alter('products', change, {})
        const applied = await alter('products', change)
        const added = defined((await structureOf('products')).columns.find((item) => item.name === 'note'))

        expect(preview.json()).toEqual({
            sql: 'ALTER TABLE "public"."products" ADD COLUMN "note" varchar(40) NOT NULL DEFAULT \'it\'\'s new\';\n'
                + 'COMMENT ON COLUMN "public"."products"."note" IS \'Internal note\';',
            statements: [
                'ALTER TABLE "public"."products" ADD COLUMN "note" varchar(40) NOT NULL DEFAULT \'it\'\'s new\'',
                'COMMENT ON COLUMN "public"."products"."note" IS \'Internal note\'',
            ],
            destructive: false,
        })
        expect(unconfirmed.statusCode).toBe(409)
        expect(applied.statusCode, applied.body).toBe(200)
        expect(added).toMatchObject({
            columnType: 'character varying(40)',
            nullable: false,
            comment: 'Internal note',
        })
        expect((await alter('products', {
            operation: 'modifyColumn',
            original: 'note',
            column: column({
                defaultKind: 'value',
                defaultValue: 'it\'s new',
                nullable: true,
                comment: 'Internal note',
            }),
        }, {
            preview: true,
        })).json().statements).toEqual(['ALTER TABLE "public"."products" ALTER COLUMN "note" DROP NOT NULL'])
        expect(await pgQuery('SELECT DISTINCT note FROM products', [], database)).toEqual([
            {
                note: 'it\'s new',
            },
        ])
    })

    it('changes name, type, nullability, default, identity and comment of a column in one transaction', async () => {
        const current = defined((await structureOf('products')).columns.find((item) => item.name === 'note'))
        const changed = await alter('products', {
            operation: 'modifyColumn',
            original: 'note',
            column: column({
                name: 'remark',
                type: 'text',
                nullable: true,
                defaultKind: 'expression',
                defaultValue: current.defaultValue,
                comment: '',
            }),
        })
        const remark = defined((await structureOf('products')).columns.find((item) => item.name === 'remark'))
        const counter = await alter('settings', {
            operation: 'addColumn',
            column: column({
                name: 'counter',
                type: 'integer',
                nullable: false,
                autoIncrement: true,
            }),
        })
        const settings = await structureOf('settings')
        const unchanged = await alter('products', {
            operation: 'modifyColumn',
            original: 'remark',
            column: column({
                name: 'remark',
                type: 'text',
                defaultKind: 'expression',
                defaultValue: remark.defaultValue,
            }),
        })
        const failing = await alter('products', {
            operation: 'modifyColumn',
            original: 'remark',
            column: column({
                name: 'remark',
                type: 'integer',
                defaultKind: 'expression',
                defaultValue: remark.defaultValue,
                comment: 'never written',
            }),
        })

        expect(changed.statusCode, changed.body).toBe(200)
        expect(changed.json().statements).toEqual([
            'ALTER TABLE "public"."products" RENAME COLUMN "note" TO "remark"',
            'ALTER TABLE "public"."products" ALTER COLUMN "remark" TYPE text USING "remark"::text',
            'ALTER TABLE "public"."products" ALTER COLUMN "remark" DROP NOT NULL',
            'COMMENT ON COLUMN "public"."products"."remark" IS NULL',
        ])
        expect(remark).toMatchObject({
            columnType: 'text',
            nullable: true,
            comment: '',
        })
        expect(counter.statusCode, counter.body).toBe(200)
        expect(settings.columns.find((item) => item.name === 'counter')?.extra).toBe('identity')
        expect(unchanged.statusCode).toBe(400)
        expect(unchanged.json().error).toBe('Nothing changes')
        expect(failing.statusCode).toBe(400)
        expect(failing.json().error).toContain('integer')
        expect((await structureOf('products')).columns.find((item) => item.name === 'remark')?.comment).toBe('')
    })

    it('rejects unknown types, default expressions and FULLTEXT indexes', async () => {
        const injected = await alter('products', {
            operation: 'addColumn',
            column: column({
                type: 'int; DROP TABLE orders',
            }),
        })
        const expression = await alter('products', {
            operation: 'addColumn',
            column: column({
                defaultKind: 'expression',
                defaultValue: 'pg_sleep(10)',
            }),
        })
        const fulltext = await alter('products', {
            operation: 'addIndex',
            name: 'products_name_ft',
            columns: ['name'],
            kind: 'fulltext',
        })

        expect(injected.json().error).toBe('Unsupported column type int; DROP TABLE orders')
        expect(expression.json().error).toContain('Default expression must be')
        expect(fulltext.json().error).toContain('no FULLTEXT index')
    })

    it('adds and drops indexes, unique constraints and foreign keys across schemas', async () => {
        const unique = await alter('audit.events', {
            operation: 'addIndex',
            name: 'events_message_order',
            columns: ['message', 'order_id'],
            kind: 'unique',
        })
        const foreignKey = await alter('settings', {
            operation: 'addForeignKey',
            name: 'settings_counter_fk',
            columns: ['counter'],
            referencedTable: 'orders',
            referencedColumns: ['id'],
            onDelete: 'set null',
            onUpdate: 'cascade',
        })
        const events = await structureOf('audit.events')
        const settings = await structureOf('settings')

        expect(unique.json().sql).toBe('CREATE UNIQUE INDEX "events_message_order" ON "audit"."events" '
            + '("message", "order_id");')
        expect(events.indexes.find((index) => index.name === 'events_message_order')?.unique).toBe(true)
        expect(foreignKey.statusCode, foreignKey.body).toBe(200)
        expect(settings.foreignKeys.find((key) => key.name === 'settings_counter_fk')?.referencedTable).toBe('orders')

        const dropIndex = await alter('audit.events', {
            operation: 'dropIndex',
            name: 'events_message_order',
        }, {
            confirmText: 'audit.events',
        })
        const primary = defined(settings.indexes.find((index) => index.primary))
        const dropPrimary = await alter('settings', {
            operation: 'dropIndex',
            name: primary.name,
        }, {
            preview: true,
        })
        const dropKey = await alter('settings', {
            operation: 'dropForeignKey',
            name: 'settings_counter_fk',
        })

        expect(dropIndex.json().sql).toBe('DROP INDEX "audit"."events_message_order";')
        expect(dropPrimary.json()).toMatchObject({
            sql: `ALTER TABLE "public"."settings" DROP CONSTRAINT "${primary.name}";`,
            destructive: true,
        })
        expect(dropKey.statusCode, dropKey.body).toBe(200)
        expect((await structureOf('settings')).foreignKeys).toEqual([])
        expect((await structureOf('audit.events')).indexes.map((index) => index.name))
            .not.toContain('events_message_order')
    })

    it('drops a column only with the table name typed', async () => {
        const unconfirmed = await alter('products', {
            operation: 'dropColumn',
            column: 'remark',
        })
        const dropped = await alter('products', {
            operation: 'dropColumn',
            column: 'remark',
        }, {
            confirmText: 'products',
        })

        expect(unconfirmed.statusCode).toBe(409)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect((await structureOf('products')).columns.map((item) => item.name)).not.toContain('remark')
    })

    it('renames a table inside its schema or moves it to another schema', async () => {
        const inside = await alter('audit.events', {
            operation: 'renameTable',
            name: 'log',
        })
        const moved = await alter('settings', {
            operation: 'renameTable',
            name: 'audit.options',
        })
        const tables = (await context.app.inject({
            method: 'GET',
            url: `${base}/tables`,
            headers,
        })).json() as Array<{
            name: string
        }>

        expect(inside.json().statements).toEqual(['ALTER TABLE "audit"."events" RENAME TO "log"'])
        expect(moved.json().statements).toEqual([
            'ALTER TABLE "public"."settings" SET SCHEMA "audit"',
            'ALTER TABLE "audit"."settings" RENAME TO "options"',
        ])
        expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining(['audit.log', 'audit.options']))
    })

    it('creates a table with an identity key and column comments', async () => {
        const table = {
            name: 'invoices',
            columns: [
                column({
                    name: 'id',
                    type: 'bigint',
                    nullable: false,
                    autoIncrement: true,
                }),
                column({
                    name: 'note',
                    comment: 'Free text',
                }),
            ],
            primaryKey: ['id'],
        }
        const unconfirmed = await post(`${base}/create-table`, {
            table,
        })
        const created = await post(`${base}/create-table`, {
            table,
            confirmed: true,
        })
        const structure = await structureOf('invoices')

        expect(unconfirmed.statusCode).toBe(409)
        expect(created.statusCode, created.body).toBe(200)
        expect(structure.columns.map((item) => item.name)).toEqual(['id', 'note'])
        expect(structure.columns[0].extra).toContain('identity')
        expect(structure.columns[1].comment).toBe('Free text')
        expect(structure.indexes.some((index) => index.primary)).toBe(true)
    })

    it('adds, changes and drops generated columns and CHECK constraints', async () => {
        const added = await alter('products', {
            operation: 'addColumn',
            column: column({
                name: 'price_doubled',
                type: 'numeric(12,2)',
                generated: {
                    expression: 'price * 2',
                    stored: true,
                },
            }),
        })
        const changed = await alter('products', {
            operation: 'modifyColumn',
            original: 'price_doubled',
            column: column({
                name: 'price_doubled',
                type: 'numeric(14,2)',
                generated: {
                    expression: 'price * 3',
                    stored: true,
                },
            }),
        })
        const switched = await alter('products', {
            operation: 'modifyColumn',
            original: 'sku',
            column: column({
                name: 'sku',
                type: 'text',
                generated: {
                    expression: 'title',
                    stored: true,
                },
            }),
        }, {
            preview: true,
        })
        const check = await alter('products', {
            operation: 'addCheck',
            name: 'products_price_positive',
            expression: 'price >= 0',
        })
        const tripped = await pgQuery('INSERT INTO products (sku, title, price) VALUES (\'NEG\', \'x\', -1)', [],
            database).then(() => null, (failure: Error) => failure.message)
        const structure = await structureOf('products')
        const plain = await alter('products', {
            operation: 'modifyColumn',
            original: 'price_doubled',
            column: column({
                name: 'price_doubled',
                type: 'numeric(12,2)',
            }),
        })
        const dropped = await alter('products', {
            operation: 'dropCheck',
            name: 'products_price_positive',
        })
        const after = await structureOf('products')

        expect(added.statusCode, added.body).toBe(200)
        expect(changed.statusCode, changed.body).toBe(200)
        expect(switched.statusCode).toBe(400)
        expect(check.statusCode, check.body).toBe(200)
        expect(tripped).toMatch(/products_price_positive/)
        expect(structure.columns.find((item) => item.name === 'price_doubled')).toMatchObject({
            extra: 'STORED GENERATED',
            expression: '(price * (3)::numeric)',
            defaultValue: null,
        })
        expect(structure.checks).toEqual([{
            name: 'products_price_positive',
            expression: 'price >= 0::numeric',
        }])
        expect(plain.statusCode, plain.body).toBe(200)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(after.columns.find((item) => item.name === 'price_doubled')?.expression).toBeUndefined()
        expect(after.checks).toEqual([])
        await alter('products', {
            operation: 'dropColumn',
            column: 'price_doubled',
        }, {
            confirmText: 'products',
        })
    })

    it('copies a table with rows, skips generated columns and keeps new ids free', async () => {
        const copied = await alter('products', {
            operation: 'copyTable',
            name: 'products_copy',
            withData: true,
        })
        const count = async (table: string) => Number((await pgQuery<{
            total: string
        }>(`SELECT count(*) AS total FROM ${table}`, [], database))[0].total)
        const structure = await structureOf('products_copy')

        expect(copied.statusCode, copied.body).toBe(200)
        expect(await count('products_copy')).toBe(await count('products'))
        expect(structure.columns.map((item) => item.name)).toContain('price_with_vat')
        expect(structure.indexes.some((index) => index.unique && ! index.primary)).toBe(true)
        await pgQuery('INSERT INTO products_copy (sku, title, price) VALUES (\'COPY-1\', \'Copy\', 1)', [], database)
        expect(await count('products_copy')).toBe(await count('products') + 1)
    })

    it('lists and edits views, functions and triggers in one transaction', async () => {
        const url = `${base}/objects`
        const listed = (await context.app.inject({
            method: 'GET',
            url,
            headers,
        })).json() as {
            kinds: string[]
            objects: Array<{
                kind: string
                key: string
                name: string
                table: string | null
                detail: string
            }>
        }
        const created = await post(url, {
            change: {
                action: 'create',
                kind: 'function',
                sql: 'CREATE FUNCTION double_it(value integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN value * 2',
            },
            confirmed: true,
        })
        const broken = await post(url, {
            change: {
                action: 'replace',
                kind: 'view',
                key: 'public.paid_orders',
                sql: 'CREATE VIEW paid_orders AS SELECT missing_column FROM orders',
            },
            confirmed: true,
        })
        const dropped = await post(url, {
            change: {
                action: 'drop',
                kind: 'function',
                key: 'public.double_it(value integer)',
            },
            confirmText: 'double_it',
        })

        expect(listed.kinds).toEqual(['view', 'trigger', 'function', 'procedure'])
        expect(listed.objects.find((item) => item.kind === 'function')).toMatchObject({
            name: 'audit.log_status',
            detail: '() returns trigger',
        })
        expect(listed.objects.find((item) => item.kind === 'trigger')).toMatchObject({
            name: 'orders_audit',
            table: 'orders',
            detail: 'AFTER UPDATE OF status',
        })
        expect(created.statusCode, created.body).toBe(200)
        expect(broken.statusCode).toBeGreaterThanOrEqual(400)
        expect(await pgQuery('SELECT count(*)::int AS total FROM paid_orders WHERE false', [], database)).toEqual([
            {
                total: 0,
            },
        ])
        expect(dropped.statusCode, dropped.body).toBe(200)
    })

    it('sets the table comment and runs maintenance outside a transaction', async () => {
        const commented = await alter('products_copy', {
            operation: 'setTableComment',
            comment: 'Copy for tests',
        })
        const engine = await alter('products_copy', {
            operation: 'changeEngine',
            engine: 'Aria',
        })
        const results = await Promise.all(['analyze', 'vacuum', 'reindex'].map((action) =>
            post(`${base}/tables/products_copy/maintenance`, {
                action,
                confirmed: true,
            })))
        const tables = (await context.app.inject({
            method: 'GET',
            url: `${base}/tables`,
            headers,
        })).json() as Array<{
            name: string
            comment: string
        }>

        expect(commented.statusCode, commented.body).toBe(200)
        expect(engine.statusCode).toBe(400)
        expect(results.map((response) => response.statusCode)).toEqual([200, 200, 200])
        expect(results[1].json().sql).toBe('VACUUM (ANALYZE) "public"."products_copy"')
        expect(tables.find((item) => item.name === 'products_copy')?.comment).toBe('Copy for tests')
    })

    it('shows server variables and status', async () => {
        const variables = (await context.app.inject({
            method: 'GET',
            url: '/api/c/pg/server/variables',
            headers,
        })).json() as Array<{
            name: string
            category: string | null
            source: string | null
            changed: boolean | null
        }>
        const status = (await context.app.inject({
            method: 'GET',
            url: '/api/c/pg/server/status',
            headers,
        })).json() as {
            metrics: Array<{
                key: string
                value: number | null
            }>
            values: Array<{
                name: string
                group: string | null
            }>
        }

        expect(variables.find((item) => item.name === 'shared_buffers')?.category).toEqual(expect.any(String))
        expect(variables.find((item) => item.name === 'listen_addresses')).toMatchObject({
            source: 'config file',
            changed: true,
        })
        expect(variables.find((item) => item.name === 'client_encoding')?.changed).toBe(false)
        expect(status.metrics.find((metric) => metric.key === 'connections')?.value).toBeGreaterThan(0)
        expect(status.metrics.find((metric) => metric.key === 'cache')?.value).toEqual(expect.any(Number))
        expect(status.values).toContainEqual(expect.objectContaining({
            name: 'xact_commit',
            group: 'All databases',
        }))
    })

    it('empties and deletes a table', async () => {
        const emptied = await alter('audit.log', {
            operation: 'truncateTable',
        }, {
            confirmText: 'audit.log',
        })
        const dropped = await alter('audit.options', {
            operation: 'dropTable',
        }, {
            confirmText: 'audit.options',
        })

        expect(emptied.json().sql).toBe('TRUNCATE TABLE "audit"."log" RESTART IDENTITY;')
        expect(await pgQuery('SELECT count(*)::int AS total FROM audit.log', [], database)).toEqual([
            {
                total: 0,
            },
        ])
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(await pgQuery('SELECT to_regclass(\'audit.options\') AS name', [], database)).toEqual([
            {
                name: null,
            },
        ])
    })
})
