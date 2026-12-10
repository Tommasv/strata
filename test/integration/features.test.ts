import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { createDatabase, dropDatabase, fingerprint, headers, query, rootConnection, testApp } from './helpers.js'

const source = 'strata_it_features'
const copy = 'strata_it_features_copy'
const renamed = 'strata_it_features_renamed'
const changed = 'strata_it_features_changed'
const anonymized = 'strata_it_features_anon'
const context = testApp()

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

const finish = async (response: {
    json: () => {
        operationId: string
    }
}) =>
    context.snapshots.wait(response.json().operationId)

const all = [source, copy, renamed, changed, anonymized]

const viewDefinitions = async (database: string): Promise<string[]> => (await query<{
    definition: string
}>('SELECT VIEW_DEFINITION AS definition FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?', [database]))
    .map((row) => row.definition)

beforeAll(async () => {
    for (const name of all) {
        await dropDatabase(name)
    }

    for (const row of await query<{
        name: string
    }>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE \'\\_\\_strata\\_%\'')) {
        await dropDatabase(row.name)
    }

    await createDatabase(source)
})

afterAll(async () => {
    await context.close()

    for (const name of all) {
        await dropDatabase(name)
    }
})

describe('duplicate and rename', () => {
    it('duplicates a database with data, views, triggers and routines pointing at the copy', async () => {
        const operation = await finish(await post(`/api/c/it/db/${source}/duplicate`, {
            target: copy,
        }))
        const original = await fingerprint(source)

        expect(operation.state).toBe('done')
        expect(await fingerprint(copy)).toEqual(original)
        expect((await viewDefinitions(copy)).join()).not.toContain(`\`${source}\``)
    })

    it('refuses to overwrite an existing database', async () => {
        const operation = await finish(await post(`/api/c/it/db/${source}/duplicate`, {
            target: copy,
        }))

        expect(operation.state).toBe('rolled-back')
        expect(operation.error).toContain('already exists')
        expect(await fingerprint(copy)).toEqual(await fingerprint(source))
    })

    it('renames a database, keeps its saved states and asks for the name first', async () => {
        await finish(await post(`/api/c/it/db/${copy}/snapshots`, {
            name: 'before rename',
        }))
        const before = await fingerprint(copy)
        const layout = await context.app.inject({
            method: 'PUT',
            url: '/api/c/it/sidebar',
            headers,
            payload: {
                pinned: [],
                groups: [
                    {
                        id: 'work',
                        name: 'Work',
                        databases: [source, copy],
                    },
                ],
                sort: 'name',
            },
        })
        expect(layout.statusCode, layout.body).toBe(200)
        const unconfirmed = await post(`/api/c/it/db/${copy}/rename`, {
            target: renamed,
        })
        const response = await post(`/api/c/it/db/${copy}/rename`, {
            target: renamed,
            confirmText: copy,
        })
        const states = (await get(`/api/c/it/db/${renamed}/snapshots`)).json()

        expect(unconfirmed.statusCode).toBe(409)
        expect(response.statusCode, response.body).toBe(200)
        expect(await fingerprint(renamed)).toEqual(before)
        expect((await query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [copy])).length).toBe(0)
        expect(states.snapshots.map((item: {
            name: string
        }) => item.name)).toContain('before rename')
        expect((await viewDefinitions(renamed)).join()).not.toContain(`\`${copy}\``)
        expect((await get('/api/c/it/sidebar')).json().groups[0].databases).toEqual([source, renamed])
    })
})

describe('schema comparison', () => {
    it('generates a migration that makes the schemas equal', async () => {
        await finish(await post(`/api/c/it/db/${source}/duplicate`, {
            target: changed,
        }))
        await query(`ALTER TABLE ${changed}.customers ADD COLUMN loyalty INT NOT NULL DEFAULT 0 AFTER email,
            DROP COLUMN notes, MODIFY name VARCHAR(200) NOT NULL, ADD INDEX customers_country (country)`)
        await query(`ALTER TABLE ${changed}.orders DROP FOREIGN KEY orders_customer`)
        await query(`ALTER TABLE ${changed}.orders ADD CONSTRAINT orders_customer FOREIGN KEY (customer_id)
            REFERENCES customers (id) ON DELETE CASCADE`)
        await query(`CREATE TABLE ${changed}.coupons (code VARCHAR(20) PRIMARY KEY, discount DECIMAL(5,2) NOT NULL)`)
        await query(`DROP TABLE ${changed}.settings`)

        const diff = (await get(`/api/c/it/diff?from=${source}&to=${changed}`)).json()
        const kinds = Object.fromEntries(diff.changes.map((item: {
            table: string
            kind: string
        }) =>
            [item.table, item.kind]))

        expect(kinds).toEqual({
            coupons: 'added',
            customers: 'changed',
            orders: 'changed',
            settings: 'removed',
        })

        const connection = await rootConnection()
        await connection.query(`USE ${source}`)

        for (const statement of diff.statements) {
            await connection.query(statement)
        }

        await connection.end()
        const after = (await get(`/api/c/it/diff?from=${source}&to=${changed}`)).json()

        expect(after.changes).toEqual([])
    })
})

describe('row comparison of saved states', () => {
    it('lists added, removed and changed rows', async () => {
        await finish(await post(`/api/c/it/db/${renamed}/snapshots`, {
            name: 'rows',
        }))
        const state = (await get(`/api/c/it/db/${renamed}/snapshots`)).json().snapshots
            .find((item: {
                name: string
            }) => item.name === 'rows')
        await query(`INSERT INTO ${renamed}.products (sku, title, price) VALUES ('NEW-1', 'Added', 1)`)
        await query(`DELETE FROM ${renamed}.order_items WHERE product_id IN (1, 2)`)
        await query(`DELETE FROM ${renamed}.products WHERE id IN (1, 2)`)
        await query(`UPDATE ${renamed}.products SET price = price + 1 WHERE id = 3`)

        const diff = (await get(`/api/c/it/db/${renamed}/snapshots/${state.id}/compare/products`)).json()

        expect(diff.counts).toEqual({
            added: 1,
            removed: 2,
            changed: 1,
        })
        expect(diff.changed[0].columns).toEqual(['price'])
        expect(diff.removed.map((row: {
            id: number
        }) => Number(row.id))).toEqual([1, 2])
    })
})

describe('anonymized copy', () => {
    it('detects personal columns and replaces them in a copy', async () => {
        const detected = (await get(`/api/c/it/db/${source}/anonymize`)).json().detected
        const rules = detected.map((item: {
            table: string
            column: string
            rule: string
            source: string
        }) => ({
            table: item.table,
            column: item.column,
            rule: item.rule,
            source: item.source,
        }))

        expect(rules).toEqual(expect.arrayContaining([
            {
                table: 'customers',
                column: 'email',
                rule: 'email',
                source: 'name',
            },
            {
                table: 'customers',
                column: 'phone',
                rule: 'phone',
                source: 'name',
            },
            {
                table: 'customers',
                column: 'name',
                rule: 'fullName',
                source: 'name',
            },
        ]))
        expect(rules.some((rule: {
            table: string
        }) => rule.table === 'products')).toBe(false)

        const operation = await finish(await post(`/api/c/it/db/${source}/anonymize`, {
            target: anonymized,
            rules,
            saveState: true,
        }))
        const report = operation.detail.report as {
            columns: Array<{
                table: string
                column: string
                values: number
            }>
        }
        const states = (await get(`/api/c/it/db/${anonymized}/snapshots`)).json().snapshots as Array<{
            name: string
        }>
        const [same] = await query<{
            total: string
        }>(`SELECT COUNT(*) AS total FROM ${anonymized}.customers a JOIN ${source}.customers s ON s.id = a.id
            WHERE a.email = s.email OR a.phone = s.phone OR a.name = s.name`)
        const [counts] = await query<{
            original: string
            copy: string
            nulls: string
            unique: string
        }>(`SELECT (SELECT COUNT(*) FROM ${source}.customers) AS original,
            (SELECT COUNT(*) FROM ${anonymized}.customers) AS copy,
            (SELECT COUNT(*) FROM ${anonymized}.customers WHERE phone IS NULL) AS nulls,
            (SELECT COUNT(DISTINCT email) FROM ${anonymized}.customers) AS \`unique\``)
        const [triggers] = await query<{
            total: string
        }>('SELECT COUNT(*) AS total FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?', [anonymized])
        const [audit] = await query<{
            total: string
        }>(`SELECT COUNT(*) AS total FROM ${anonymized}.audit_log`)

        expect(operation.state, operation.error ?? '').toBe('done')
        expect(Number(same.total)).toBe(0)
        expect(counts.copy).toBe(counts.original)
        expect(Number(counts.nulls)).toBeGreaterThan(0)
        expect(counts.unique).toBe(counts.original)
        expect(Number(triggers.total)).toBe(1)
        expect(Number(audit.total)).toBe(0)
        expect(report.columns.find((item) => item.column === 'email')?.values).toBe(Number(counts.original))
        expect(JSON.stringify(report)).not.toContain('@example.test')
        expect(operation.detail.stateSaved).toBe(true)
        expect(states.map((item) => item.name)).toContain(`Anonymized copy of ${source}`)
    })

    it('refuses a rule without its source', async () => {
        const response = await post(`/api/c/it/db/${source}/anonymize`, {
            target: `${anonymized}_x`,
            rules: [
                {
                    table: 'customers',
                    column: 'email',
                    rule: 'email',
                },
            ],
        })

        expect(response.statusCode).toBe(400)
    })
})

describe('live queries', () => {
    it('shows queries of other connections with their database and restores the server settings', async () => {
        const [before] = await query<{
            log: string
        }>('SELECT @@global.general_log AS log')
        const unconfirmed = await post('/api/c/it/live/start', {
            minutes: 1,
        })
        const started = await post('/api/c/it/live/start', {
            minutes: 1,
            confirmed: true,
        })
        const app = await rootConnection()
        await app.query(`USE ${source}`)

        for (let id = 1; id <= 12; id++) {
            await app.query('SELECT * FROM orders WHERE id = ?', [id])
        }

        await app.end()
        const status = (await get(`/api/c/it/live?database=${source}`)).json()
        const group = status.groups.find((item: {
            pattern: string
        }) => item.pattern === 'SELECT * FROM orders WHERE id = ?')
        await post('/api/c/it/live/stop')
        const [after] = await query<{
            log: string
        }>('SELECT @@global.general_log AS log')

        expect(unconfirmed.statusCode).toBe(409)
        expect(started.statusCode).toBe(200)
        expect(group.count).toBe(12)
        expect(group.database).toBe(source)
        expect(group.repeatedInBurst).toBe(true)
        expect(after.log).toBe(before.log)
    })
})

describe('structure changes', () => {
    const base = `/api/c/it/db/${source}/tables/products/alter`

    it('previews and applies column and index changes', async () => {
        const column = {
            name: 'stock',
            type: 'int unsigned',
            nullable: false,
            defaultKind: 'value',
            defaultValue: '0',
            autoIncrement: false,
            comment: '',
            after: 'price',
        }
        const preview = (await post(base, {
            change: {
                operation: 'addColumn',
                column,
            },
            preview: true,
        })).json()
        const unconfirmed = await post(base, {
            change: {
                operation: 'addColumn',
                column,
            },
        })
        const applied = await post(base, {
            change: {
                operation: 'addColumn',
                column,
            },
            confirmed: true,
        })
        const index = await post(base, {
            change: {
                operation: 'addIndex',
                name: 'products_stock',
                columns: ['stock'],
                kind: 'index',
            },
            confirmed: true,
        })
        const structure = (await get(`/api/c/it/db/${source}/tables/products`)).json()

        expect(preview.sql).toBe(`ALTER TABLE \`${source}\`.\`products\` ADD COLUMN \`stock\` int unsigned NOT NULL `
            + 'DEFAULT \'0\' AFTER `price`')
        expect(unconfirmed.statusCode).toBe(409)
        expect(applied.statusCode).toBe(200)
        expect(index.statusCode).toBe(200)
        expect(structure.columns.map((item: {
            name: string
        }) => item.name)).toContain('stock')
        expect(structure.indexes.map((item: {
            name: string
        }) => item.name)).toContain('products_stock')
    })

    it('requires the table name for destructive changes and rejects unsafe types', async () => {
        const drop = await post(base, {
            change: {
                operation: 'dropColumn',
                column: 'stock',
            },
            confirmed: true,
        })
        const typed = await post(base, {
            change: {
                operation: 'dropColumn',
                column: 'stock',
            },
            confirmText: 'products',
        })
        const injected = await post(base, {
            change: {
                operation: 'addColumn',
                column: {
                    name: 'x',
                    type: 'int; DROP TABLE orders',
                    nullable: true,
                    defaultKind: 'none',
                    defaultValue: '',
                    autoIncrement: false,
                    comment: '',
                    after: null,
                },
            },
            confirmed: true,
        })

        expect(drop.statusCode).toBe(409)
        expect(typed.statusCode).toBe(200)
        expect(injected.statusCode).toBe(400)
    })

    it('adds, changes and reads generated columns and CHECK constraints', async () => {
        const generated = (expression: string, stored: boolean) => ({
            name: 'price_doubled',
            type: 'decimal(12,2)',
            nullable: true,
            defaultKind: 'none',
            defaultValue: '',
            autoIncrement: false,
            comment: '',
            after: null,
            generated: {
                expression,
                stored,
            },
        })
        const preview = (await post(base, {
            change: {
                operation: 'addColumn',
                column: generated('price * 2', true),
            },
            preview: true,
        })).json()
        const added = await post(base, {
            change: {
                operation: 'addColumn',
                column: generated('price * 2', true),
            },
            confirmed: true,
        })
        const changed = await post(base, {
            change: {
                operation: 'modifyColumn',
                original: 'price_doubled',
                column: generated('price * 3', true),
            },
            confirmed: true,
        })
        const virtual = await post(base, {
            change: {
                operation: 'modifyColumn',
                original: 'price_doubled',
                column: generated('price * 3', false),
            },
            preview: true,
        })
        const check = await post(base, {
            change: {
                operation: 'addCheck',
                name: 'products_price_positive',
                expression: 'price >= 0',
            },
            confirmed: true,
        })
        const injected = await post(base, {
            change: {
                operation: 'addCheck',
                name: 'broken',
                expression: 'price >= 0); DROP TABLE orders; --',
            },
            confirmed: true,
        })
        const structure = (await get(`/api/c/it/db/${source}/tables/products`)).json() as {
            columns: Array<{
                name: string
                extra: string
                expression?: string
            }>
            checks: Array<{
                name: string
                expression: string
            }>
        }
        const doubled = structure.columns.find((item) => item.name === 'price_doubled')
        const dropped = await post(base, {
            change: {
                operation: 'dropCheck',
                name: 'products_price_positive',
            },
            confirmed: true,
        })
        const removed = await post(base, {
            change: {
                operation: 'dropColumn',
                column: 'price_doubled',
            },
            confirmText: 'products',
        })
        const after = (await get(`/api/c/it/db/${source}/tables/products`)).json() as {
            checks: unknown[]
        }

        expect(preview.sql).toBe(`ALTER TABLE \`${source}\`.\`products\` ADD COLUMN \`price_doubled\` decimal(12,2) `
            + 'GENERATED ALWAYS AS (price * 2) STORED')
        expect(added.statusCode, added.body).toBe(200)
        expect(changed.statusCode, changed.body).toBe(200)
        expect(virtual.statusCode).toBe(400)
        expect(check.statusCode, check.body).toBe(200)
        expect(injected.statusCode).toBe(400)
        expect(doubled?.extra).toMatch(/STORED GENERATED/i)
        expect(doubled?.expression).toMatch(/`price` \* 3/)
        expect(structure.columns.find((item) => item.name === 'price_with_vat')?.expression).toMatch(/price/)
        expect(structure.checks).toEqual([{
            name: 'products_price_positive',
            expression: '`price` >= 0',
        }])
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(removed.statusCode, removed.body).toBe(200)
        expect(after.checks).toEqual([])
    })
})

describe('new tables', () => {
    it('creates a table with a primary key after showing the SQL', async () => {
        const url = `/api/c/it/db/${source}/create-table`
        const table = {
            name: 'invoices',
            columns: [
                {
                    name: 'id',
                    type: 'int unsigned',
                    nullable: false,
                    defaultKind: 'none',
                    defaultValue: '',
                    autoIncrement: true,
                    comment: '',
                    after: null,
                },
                {
                    name: 'issued_at',
                    type: 'datetime',
                    nullable: false,
                    defaultKind: 'expression',
                    defaultValue: 'CURRENT_TIMESTAMP',
                    autoIncrement: false,
                    comment: '',
                    after: null,
                },
            ],
            primaryKey: ['id'],
        }
        const preview = (await post(url, {
            table,
            preview: true,
        })).json()
        const unconfirmed = await post(url, {
            table,
        })
        const created = await post(url, {
            table,
            confirmed: true,
        })
        const again = await post(url, {
            table,
            confirmed: true,
        })
        const structure = (await get(`/api/c/it/db/${source}/tables/invoices`)).json()

        expect(preview.sql).toContain(`CREATE TABLE \`${source}\`.\`invoices\``)
        expect(unconfirmed.statusCode).toBe(409)
        expect(created.statusCode, created.body).toBe(200)
        expect(again.statusCode).toBeGreaterThanOrEqual(400)
        expect(structure.columns.map((item: {
            name: string
        }) => item.name)).toEqual(['id', 'issued_at'])
        expect(structure.primaryKey).toEqual(['id'])
    })
})

describe('database objects', () => {
    const url = `/api/c/it/db/${source}/objects`

    type Listed = {
        kinds: string[]
        objects: Array<{
            kind: string
            key: string
            name: string
            table: string | null
            detail: string
            sql: string
        }>
    }

    it('lists, creates, replaces and deletes views, triggers, routines and events', async () => {
        const listed = (await get(url)).json() as Listed
        const created = await post(url, {
            change: {
                action: 'create',
                kind: 'function',
                sql: 'CREATE FUNCTION double_it(value INT) RETURNS INT DETERMINISTIC RETURN value * 2;',
            },
            confirmed: true,
        })
        const broken = await post(url, {
            change: {
                action: 'replace',
                kind: 'view',
                key: 'paid_orders',
                sql: 'CREATE VIEW paid_orders AS SELECT missing_column FROM orders',
            },
            confirmed: true,
        })
        const replaced = await post(url, {
            change: {
                action: 'replace',
                kind: 'view',
                key: 'paid_orders',
                sql: 'CREATE VIEW paid_orders AS SELECT id, total FROM orders WHERE status = \'paid\'',
            },
            confirmed: true,
        })
        const unconfirmed = await post(url, {
            change: {
                action: 'drop',
                kind: 'function',
                key: 'double_it',
            },
            confirmed: true,
        })
        const after = (await get(url)).json() as Listed
        const doubled = await query<{
            value: number
        }>(`SELECT \`${source}\`.double_it(21) AS value`)
        const dropped = await post(url, {
            change: {
                action: 'drop',
                kind: 'function',
                key: 'double_it',
            },
            confirmText: 'double_it',
        })

        expect(listed.kinds).toEqual(['view', 'trigger', 'procedure', 'function', 'event'])
        expect(listed.objects.map((item) => `${item.kind}:${item.name}`)).toEqual([
            'procedure:order_count',
            'trigger:orders_audit',
            'view:paid_orders',
        ])
        expect(listed.objects.find((item) => item.kind === 'trigger')).toMatchObject({
            table: 'orders',
            detail: 'AFTER UPDATE',
        })
        expect(created.statusCode, created.body).toBe(200)
        expect(broken.statusCode).toBeGreaterThanOrEqual(400)
        expect(replaced.statusCode, replaced.body).toBe(200)
        expect(after.objects.find((item) => item.name === 'paid_orders')?.sql).not.toContain('customer_id')
        expect(after.objects.find((item) => item.name === 'double_it')?.detail).toBe('returns int(11)')
        expect(doubled[0].value).toBe(42)
        expect(unconfirmed.statusCode).toBe(409)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(((await get(url)).json() as Listed).objects.some((item) => item.name === 'double_it')).toBe(false)
    })
})

describe('table copies', () => {
    it('copies a table with its indexes and rows but leaves generated columns to the server', async () => {
        const url = `/api/c/it/db/${source}/tables/products/alter`
        const change = {
            operation: 'copyTable',
            name: 'products_copy',
            withData: true,
        }
        const preview = (await post(url, {
            change,
            preview: true,
        })).json()
        const copied = await post(url, {
            change,
            confirmed: true,
        })
        const empty = await post(url, {
            change: {
                ...change,
                name: 'products_empty',
                withData: false,
            },
            confirmed: true,
        })
        const count = async (table: string) => Number((await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM \`${source}\`.\`${table}\``))[0].total)
        const structure = (await get(`/api/c/it/db/${source}/tables/products_copy`)).json()

        expect(preview.statements[0])
            .toBe(`CREATE TABLE \`${source}\`.\`products_copy\` LIKE \`${source}\`.\`products\``)
        expect(preview.statements[1]).not.toContain('price_with_vat')
        expect(copied.statusCode, copied.body).toBe(200)
        expect(empty.statusCode, empty.body).toBe(200)
        expect(await count('products_copy')).toBe(await count('products'))
        expect(await count('products_empty')).toBe(0)
        expect(structure.indexes.map((item: {
            name: string
        }) => item.name)).toContain('products_sku')
    })
})

describe('table operations', () => {
    const table = `/api/c/it/db/${source}/tables/products_copy`
    const alter = (change: Record<string, unknown>) => post(`${table}/alter`, {
        change,
        confirmed: true,
    })

    it('changes the engine, collation, comment and next id', async () => {
        const engines = (await get('/api/c/it/storage-engines')).json() as string[]
        const responses = [
            await alter({
                operation: 'changeEngine',
                engine: 'Aria',
            }),
            await alter({
                operation: 'convertCollation',
                collation: 'utf8mb4_bin',
            }),
            await alter({
                operation: 'setTableComment',
                comment: 'Copy for tests',
            }),
            await alter({
                operation: 'setAutoIncrement',
                value: 5000,
            }),
        ]
        const injected = await alter({
            operation: 'changeEngine',
            engine: 'InnoDB; DROP TABLE orders',
        })
        const summary = (await get(table)).json().table

        expect(engines[0]).toBe('InnoDB')
        expect(engines).toContain('Aria')
        expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200])
        expect(injected.statusCode).toBe(400)
        expect(summary).toMatchObject({
            engine: 'Aria',
            collation: 'utf8mb4_bin',
            comment: 'Copy for tests',
            autoIncrement: 5000,
        })
    })

    it('runs maintenance and asks before heavy actions', async () => {
        const actions = (await get(`${table}/maintenance`)).json()
        const checked = (await post(`${table}/maintenance`, {
            action: 'check',
        })).json()
        const unconfirmed = await post(`${table}/maintenance`, {
            action: 'optimize',
        })
        const optimized = await post(`${table}/maintenance`, {
            action: 'optimize',
            confirmed: true,
        })
        const vacuum = await post(`${table}/maintenance`, {
            action: 'vacuum',
            confirmed: true,
        })

        expect(actions).toEqual(['check', 'analyze', 'optimize', 'repair'])
        expect(checked.sql).toBe(`CHECK TABLE \`${source}\`.\`products_copy\``)
        expect(checked.messages).toContainEqual({
            level: 'info',
            text: 'OK',
        })
        expect(unconfirmed.statusCode).toBe(409)
        expect(optimized.statusCode, optimized.body).toBe(200)
        expect(vacuum.statusCode).toBe(400)
    })
})

describe('catalog, server overview and safe import', () => {
    it('lists every table across databases and summarises the server', async () => {
        const catalog = (await get('/api/c/it/catalog')).json()
        const server = (await get('/api/c/it/server')).json()

        expect(catalog).toContainEqual(expect.objectContaining({
            database: source,
            table: 'orders',
        }))
        expect(catalog.some((item: {
            database: string
        }) => item.database.startsWith('__strata_'))).toBe(false)
        expect(server.databases.map((item: {
            name: string
        }) => item.name)).toContain(renamed)
        expect(defined(server.databases.find((item: {
            name: string
        }) => item.name === renamed)).states).toBe(2)
        expect(server.stateBytes).toBeGreaterThan(0)
    })

    it('shows server variables and status', async () => {
        const variables = (await get('/api/c/it/server/variables')).json() as Array<{
            name: string
            value: string
            description: string | null
            category: string
            source: string | null
            changed: boolean | null
        }>
        const status = (await get('/api/c/it/server/status')).json() as {
            metrics: Array<{
                key: string
                value: number | null
            }>
            values: Array<{
                name: string
                value: string
                group: string | null
            }>
        }

        expect(variables.find((item) => item.name === 'max_connections')).toMatchObject({
            value: expect.stringMatching(/^\d+$/),
            description: expect.any(String),
            category: 'Connections and threads',
            changed: expect.any(Boolean),
        })
        expect(variables.find((item) => item.name === 'version')?.category).toBe('Server')
        expect(variables.filter((item) => item.changed === true).every((item) => item.source !== 'default')).toBe(true)
        expect(status.metrics.map((metric) => metric.key)).toContain('connections')
        expect(status.metrics.find((metric) => metric.key === 'connections')?.value).toBeGreaterThan(0)
        expect(status.values.find((item) => item.name === 'Uptime')).toMatchObject({
            group: 'Server',
        })
    })

    it('saves a state before importing and reports the import progress', async () => {
        const sql = 'CREATE TABLE imported (id INT PRIMARY KEY);\nINSERT INTO imported VALUES (1), (2);\n'
        const response = await post(`/api/c/it/db/${source}/import`, Buffer.from(sql), {
            'content-type': 'application/octet-stream',
            'x-strata-confirm': source,
            'x-strata-save-state': '1',
            'x-strata-file-name': 'small.sql',
            'x-strata-import-id': 'test-import',
        })
        const progress = (await get('/api/imports/test-import')).json()
        const states = (await get(`/api/c/it/db/${source}/snapshots`)).json().snapshots

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().tables).toBe(1)
        expect(progress.table).toBe('imported')
        expect(states.map((item: {
            name: string
        }) => item.name)).toContain('Before import of small.sql')
        expect(states[0].tables.map((item: {
            name: string
        }) => item.name)).not.toContain('imported')
    })
})
