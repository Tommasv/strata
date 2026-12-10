import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseConfigDocument } from '../../src/config.js'
import { headers, testApp, testConfig } from './helpers.js'
import { dropPgDatabase, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_objects'
const reader = 'strata_it_pg_reader'
const context = testApp({
    connections: [...testConfig().connections, ...parseConfigDocument(`
connections:
    - id: pg-reader
      engine: postgres
      host: ${pgHost}
      user: ${reader}
      password: secret
      mode: readOnly
`).connections],
})

type Listed = {
    notes: string[]
    objects: Array<{
        kind: string
        key: string
        name: string
        table: string | null
        detail: string
        sql: string | null
    }>
}

const url = (connection = 'pg') => `/api/c/${connection}/db/${database}/objects`

const listed = async (connection = 'pg'): Promise<Listed> => {
    const response = await context.app.inject({
        method: 'GET',
        url: url(connection),
        headers,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as Listed
}

const change = (payload: Record<string, unknown>, connection = 'pg') => context.app.inject({
    method: 'POST',
    url: url(connection),
    headers,
    payload: {
        change: payload,
        confirmed: true,
        confirmText: String(payload.key ?? '').replace(/^public\./, '').replace(/\(.*$/, '')
            .replace(/^public\.\w+\./, ''),
    },
})

const run = async (payload: Record<string, unknown>) => {
    const response = await change(payload)

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as {
        sql: string
        statements: string[]
    }
}

const db = <T = Record<string, unknown>>(sql: string): Promise<T[]> => pgQuery<T>(sql, [], database)

const keyOf = async (name: string): Promise<string> =>
    (await listed()).objects.find((item) => item.name === name)?.key ?? `missing ${name}`

const names = async (): Promise<string[]> => (await listed()).objects.map((item) => `${item.kind}:${item.name}`)

beforeAll(async () => {
    await dropPgDatabase(database)
    await pgQuery(`DROP ROLE IF EXISTS ${reader}`)
    await pgQuery(`CREATE ROLE ${reader} LOGIN PASSWORD 'secret'`)
    await pgQuery(`CREATE DATABASE "${database}"`)

    for (const statement of [
        'CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL, vip boolean NOT NULL DEFAULT false)',
        'CREATE TABLE products (id int PRIMARY KEY, price numeric(10,2) NOT NULL, stock int NOT NULL)',
        'CREATE TABLE orders (id int PRIMARY KEY, customer_id int NOT NULL, status text NOT NULL)',
        'CREATE TABLE invoices (id int PRIMARY KEY, order_id int NOT NULL, total numeric(10,2) NOT NULL, '
            + 'paid_at timestamptz)',
        'CREATE TABLE price_history (product_id int NOT NULL, old_price numeric(10,2) NOT NULL)',
        'INSERT INTO customers VALUES (1, \'Alice Example\', true), (2, \'Bob Example\', false)',
        'INSERT INTO products VALUES (1, 199, 50), (2, 499, 20)',
        'INSERT INTO orders VALUES (1, 1, \'new\'), (2, 2, \'paid\')',
        'INSERT INTO invoices VALUES (1, 1, 398, NULL), (2, 2, 499, now())',
        `GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${reader}`,
    ]) {
        await db(statement)
    }
})

afterAll(async () => {
    await context.close()
    await dropPgDatabase(database)
    await pgQuery(`DROP ROLE IF EXISTS ${reader}`)
})

describe('database objects on PostgreSQL', () => {
    it('creates views, functions, procedures and triggers that do their job', async () => {
        await run({
            action: 'create',
            kind: 'view',
            sql: '-- invoices nobody paid yet\nCREATE VIEW unpaid_invoices AS SELECT i.id, i.total, c.name '
                + 'FROM invoices i JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id '
                + 'WHERE i.paid_at IS NULL;',
        })
        await run({
            action: 'create',
            kind: 'view',
            sql: 'CREATE VIEW big_unpaid AS SELECT * FROM unpaid_invoices WHERE total > 100',
        })
        await run({
            action: 'create',
            kind: 'function',
            sql: 'CREATE FUNCTION log_price_change() RETURNS trigger LANGUAGE plpgsql AS $body$\nBEGIN\n'
                + '    IF NEW.price <> OLD.price THEN\n'
                + '        INSERT INTO price_history VALUES (OLD.id, OLD.price);\n    END IF;\n'
                + '    RETURN NEW;\nEND\n$body$; -- logs every price change',
        })
        await run({
            action: 'create',
            kind: 'trigger',
            sql: 'CREATE TRIGGER products_price_history BEFORE UPDATE ON products FOR EACH ROW '
                + 'EXECUTE FUNCTION log_price_change()',
        })
        await run({
            action: 'create',
            kind: 'function',
            sql: 'CREATE FUNCTION price_with_vat(price numeric) RETURNS numeric LANGUAGE sql IMMUTABLE '
                + 'AS $$ SELECT round(price * 1.21, 2) $$',
        })
        await run({
            action: 'create',
            kind: 'procedure',
            sql: 'CREATE PROCEDURE close_orders(wanted text) LANGUAGE sql AS $$ UPDATE orders SET status = '
                + '\'closed\' WHERE status = wanted; $$',
        })

        await db('UPDATE products SET price = 249 WHERE id = 1')
        await db('CALL close_orders(\'paid\')')

        expect(await names()).toEqual([
            'view:big_unpaid',
            'procedure:close_orders',
            'function:log_price_change',
            'function:price_with_vat',
            'trigger:products_price_history',
            'view:unpaid_invoices',
        ])
        expect(await db('SELECT product_id, old_price FROM price_history')).toEqual([
            {
                product_id: 1,
                old_price: '199.00',
            },
        ])
        expect(await db('SELECT name FROM big_unpaid')).toEqual([
            {
                name: 'Alice Example',
            },
        ])
        expect(await db('SELECT price_with_vat(100) AS value')).toEqual([
            {
                value: '121.00',
            },
        ])
        expect(await db('SELECT status FROM orders ORDER BY id')).toEqual([
            {
                status: 'new',
            },
            {
                status: 'closed',
            },
        ])
    })

    it('replaces objects that others depend on in place', async () => {
        const trigger = await run({
            action: 'replace',
            kind: 'function',
            key: await keyOf('log_price_change'),
            sql: (await listed()).objects.find((item) => item.name === 'log_price_change')?.sql
                ?.replace('IF NEW.price <> OLD.price THEN', 'IF NEW.price IS DISTINCT FROM OLD.price THEN'),
        })
        const view = await run({
            action: 'replace',
            kind: 'view',
            key: await keyOf('unpaid_invoices'),
            sql: 'CREATE VIEW unpaid_invoices AS SELECT i.id, i.total, c.name, c.vip FROM invoices i '
                + 'JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id WHERE i.paid_at IS NULL',
        })

        await run({
            action: 'replace',
            kind: 'trigger',
            key: await keyOf('products_price_history'),
            sql: 'CREATE TRIGGER products_price_history BEFORE UPDATE OF price ON products FOR EACH ROW '
                + 'EXECUTE FUNCTION log_price_change()',
        })
        await run({
            action: 'replace',
            kind: 'procedure',
            key: await keyOf('close_orders'),
            sql: 'CREATE PROCEDURE close_orders(wanted text) LANGUAGE sql AS $$ UPDATE orders SET status = '
                + '\'archived\' WHERE status = wanted $$',
        })
        await db('UPDATE products SET price = 259 WHERE id = 1')

        expect(trigger.statements[0]).toMatch(/^CREATE OR REPLACE FUNCTION/)
        expect(view.statements).toEqual([expect.stringMatching(/^CREATE OR REPLACE VIEW unpaid_invoices/)])
        expect(await db('SELECT old_price FROM price_history ORDER BY old_price')).toEqual([
            {
                old_price: '199.00',
            },
            {
                old_price: '249.00',
            },
        ])
        expect((await listed()).objects.find((item) => item.name === 'products_price_history')?.detail)
            .toBe('BEFORE UPDATE OF price')
        expect(await names()).toHaveLength(6)
    })

    it('drops and creates again when a change cannot be made in place, all or nothing', async () => {
        await run({
            action: 'replace',
            kind: 'function',
            key: await keyOf('price_with_vat'),
            sql: 'CREATE FUNCTION price_with_vat(price numeric) RETURNS text LANGUAGE sql IMMUTABLE '
                + 'AS $$ SELECT round(price * 1.15, 2)::text $$',
        })
        await run({
            action: 'replace',
            kind: 'view',
            key: await keyOf('big_unpaid'),
            sql: 'CREATE VIEW big_unpaid AS SELECT id FROM unpaid_invoices WHERE total > 100',
        })

        const narrowed = await change({
            action: 'replace',
            kind: 'view',
            key: await keyOf('unpaid_invoices'),
            sql: 'CREATE VIEW unpaid_invoices AS SELECT i.id FROM invoices i WHERE i.paid_at IS NULL',
        })
        const dropped = await change({
            action: 'drop',
            kind: 'function',
            key: await keyOf('log_price_change'),
        })

        expect(await db('SELECT price_with_vat(100) AS value')).toEqual([
            {
                value: '115.00',
            },
        ])
        expect(await db('SELECT * FROM big_unpaid')).toEqual([
            {
                id: 1,
            },
        ])
        expect(narrowed.statusCode).toBe(400)
        expect(narrowed.json().error).toContain('big_unpaid depends on view unpaid_invoices')
        expect(dropped.statusCode).toBe(400)
        expect(await names()).toHaveLength(6)
        expect((await listed()).objects.find((item) => item.name === 'unpaid_invoices')?.sql).toContain('vip')
    })

    it('renames objects, changes arguments and moves triggers without leaving the old ones', async () => {
        await run({
            action: 'replace',
            kind: 'function',
            key: await keyOf('price_with_vat'),
            sql: 'CREATE FUNCTION gross_price(price numeric, rate numeric DEFAULT 0.21) RETURNS numeric '
                + 'LANGUAGE sql IMMUTABLE AS $$ SELECT round(price * (1 + rate), 2) $$',
        })
        await run({
            action: 'replace',
            kind: 'procedure',
            key: await keyOf('close_orders'),
            sql: 'CREATE PROCEDURE close_orders(wanted text, target text) LANGUAGE sql AS $$ UPDATE orders SET '
                + 'status = target WHERE status = wanted $$',
        })
        await run({
            action: 'replace',
            kind: 'trigger',
            key: await keyOf('products_price_history'),
            sql: 'CREATE TRIGGER products_price_history BEFORE UPDATE ON orders FOR EACH ROW '
                + 'EXECUTE FUNCTION log_price_change()',
        })

        const blocked = await change({
            action: 'replace',
            kind: 'function',
            key: await keyOf('log_price_change'),
            sql: 'CREATE FUNCTION audit_price_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
        })
        const all = await listed()

        expect(all.objects.map((item) => `${item.kind}:${item.name}:${item.detail}`)).toEqual([
            'view:big_unpaid:',
            'procedure:close_orders:(IN wanted text, IN target text)',
            'function:gross_price:(price numeric, rate numeric) returns numeric',
            'function:log_price_change:() returns trigger',
            'trigger:products_price_history:BEFORE UPDATE',
            'view:unpaid_invoices:',
        ])
        expect(all.objects.find((item) => item.kind === 'trigger')?.table).toBe('orders')
        expect(blocked.statusCode).toBe(400)
        expect(blocked.json().error).toContain('other objects depend on it')
        expect(all.objects.some((item) => item.name === 'audit_price_change')).toBe(false)
        expect(await db('SELECT gross_price(100) AS value')).toEqual([
            {
                value: '121.00',
            },
        ])
    })

    it('never overwrites another object when an edit lands on its name', async () => {
        await db('CREATE FUNCTION gross_price(price integer) RETURNS integer LANGUAGE sql AS $$ SELECT price $$')
        await db('CREATE TRIGGER products_price_history BEFORE UPDATE ON products FOR EACH ROW '
            + 'EXECUTE FUNCTION log_price_change()')

        const before = await listed()
        const clashes = [
            await change({
                action: 'replace',
                kind: 'view',
                key: await keyOf('big_unpaid'),
                sql: 'CREATE VIEW unpaid_invoices AS SELECT 1 AS id',
            }),
            await change({
                action: 'replace',
                kind: 'function',
                key: 'public.gross_price(price integer)',
                sql: 'CREATE FUNCTION gross_price(price numeric, rate numeric DEFAULT 0.21) RETURNS numeric '
                    + 'LANGUAGE sql IMMUTABLE AS $$ SELECT 0::numeric $$',
            }),
            await change({
                action: 'replace',
                kind: 'trigger',
                key: 'public.orders.products_price_history',
                sql: 'CREATE TRIGGER products_price_history AFTER UPDATE ON products FOR EACH ROW '
                    + 'EXECUTE FUNCTION log_price_change()',
            }),
        ]

        expect(clashes.map((response) => response.statusCode)).toEqual([400, 400, 400])
        expect(clashes.map((response) => response.json().error)).toEqual([
            expect.stringContaining('already exists'),
            expect.stringContaining('gross_price(price numeric, rate numeric) already exists'),
            expect.stringContaining('already exists'),
        ])
        expect((await listed()).objects).toEqual(before.objects)
        expect(await db('SELECT gross_price(100::numeric) AS value')).toEqual([
            {
                value: '121.00',
            },
        ])
        await db('DROP FUNCTION gross_price(integer)')
        await db('DROP TRIGGER products_price_history ON products')
    })

    it('replaces a materialized view by dropping and creating it again', async () => {
        await run({
            action: 'create',
            kind: 'view',
            sql: 'CREATE MATERIALIZED VIEW revenue AS SELECT sum(total) AS total FROM invoices',
        })

        const replaced = await run({
            action: 'replace',
            kind: 'view',
            key: await keyOf('revenue'),
            sql: 'CREATE MATERIALIZED VIEW revenue AS SELECT sum(total) AS total, count(*) AS invoices FROM invoices',
        })

        expect(replaced.statements[0]).toMatch(/^DROP MATERIALIZED VIEW/)
        expect(await db('SELECT total, invoices FROM revenue')).toEqual([
            {
                total: '897.00',
                invoices: '2',
            },
        ])
    })

    it('refuses more than one statement, even inside the same transaction', async () => {
        const responses = [
            await change({
                action: 'create',
                kind: 'view',
                sql: 'CREATE VIEW v1 AS SELECT 1; CREATE TABLE sneaky (id int)',
            }),
            await change({
                action: 'create',
                kind: 'function',
                sql: 'CREATE FUNCTION f1() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$; DROP TABLE customers',
            }),
            await change({
                action: 'replace',
                kind: 'view',
                key: await keyOf('revenue'),
                sql: 'CREATE VIEW revenue AS SELECT 1; DROP TABLE customers',
            }),
        ]

        expect(responses.map((response) => response.statusCode)).toEqual([400, 400, 400])
        expect(await db('SELECT to_regclass(\'sneaky\') AS sneaky, to_regclass(\'customers\') AS customers')).toEqual([
            {
                sneaky: null,
                customers: 'customers',
            },
        ])
    })

    it('shows every definition to a user with only SELECT and lets a read-only connection change nothing', async () => {
        const forReader = await listed('pg-reader')
        const refused = await change({
            action: 'drop',
            kind: 'view',
            key: await keyOf('big_unpaid'),
        }, 'pg-reader')

        expect(forReader.objects.map((item) => item.name)).toEqual((await listed()).objects.map((item) => item.name))
        expect(forReader.objects.every((item) => item.sql !== null)).toBe(true)
        expect(forReader.notes).toEqual([])
        expect(refused.statusCode).toBe(403)
    })
})
