import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headers, sqliteDirectory, testApp } from './helpers.js'

const database = 'strata_it_lite_objects'
const file = join(sqliteDirectory, `${database}.sqlite`)
const url = `/api/c/lite/db/${database}/objects`
const context = testApp()

type Listed = {
    kinds: string[]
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

const listed = async (): Promise<Listed> => {
    const response = await context.app.inject({
        method: 'GET',
        url,
        headers,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as Listed
}

const change = (payload: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: {
        change: payload,
        confirmed: true,
        confirmText: payload.key,
    },
})

const run = async (payload: Record<string, unknown>) => {
    const response = await change(payload)

    expect(response.statusCode, response.body).toBe(200)
}

const db = <T = Record<string, unknown>>(sql: string): T[] => {
    const connection = new Database(file)

    try {
        const statement = connection.prepare(sql)

        if (statement.reader) {
            return statement.all() as T[]
        }

        statement.run()

        return []
    } finally {
        connection.close()
    }
}

beforeAll(() => {
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
    rmSync(file, {
        force: true,
    })

    const connection = new Database(file)
    connection.exec(`
        CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE products (id INTEGER PRIMARY KEY, price REAL NOT NULL, stock INTEGER NOT NULL);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL);
        CREATE TABLE order_items (order_id INTEGER NOT NULL, product_id INTEGER NOT NULL, quantity INTEGER NOT NULL);
        CREATE TABLE invoices (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, total REAL NOT NULL, paid_at TEXT);
        CREATE TABLE price_history (product_id INTEGER NOT NULL, old_price REAL NOT NULL);
        INSERT INTO customers VALUES (1, 'Alice Example'), (2, 'Bob Example');
        INSERT INTO products VALUES (1, 199, 50), (2, 499, 20);
        INSERT INTO orders VALUES (1, 1), (2, 2);
        INSERT INTO invoices VALUES (1, 1, 398, NULL), (2, 2, 499, '2026-12-01');
    `)
    connection.close()
})

afterAll(async () => {
    await context.close()
    rmSync(file, {
        force: true,
    })
})

describe('database objects on SQLite', () => {
    it('creates views and triggers that do their job', async () => {
        await run({
            action: 'create',
            kind: 'view',
            sql: '-- invoices nobody paid yet\nCREATE VIEW unpaid_invoices AS SELECT i.id, i.total, c.name '
                + 'FROM invoices i JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id '
                + 'WHERE i.paid_at IS NULL; -- done',
        })
        await run({
            action: 'create',
            kind: 'view',
            sql: 'CREATE VIEW big_unpaid AS SELECT * FROM unpaid_invoices WHERE total > 100',
        })
        await run({
            action: 'create',
            kind: 'trigger',
            sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON order_items\nBEGIN\n'
                + '    UPDATE products SET stock = stock - NEW.quantity WHERE id = NEW.product_id;\n'
                + '    UPDATE products SET stock = 0 WHERE stock < 0;\nEND;',
        })
        await run({
            action: 'create',
            kind: 'trigger',
            sql: 'CREATE TRIGGER products_price_history BEFORE UPDATE OF price ON products '
                + 'WHEN NEW.price <> OLD.price BEGIN INSERT INTO price_history VALUES (OLD.id, OLD.price); END',
        })

        db('INSERT INTO order_items VALUES (1, 1, 3)')
        db('UPDATE products SET price = 249 WHERE id = 1')

        const all = await listed()

        expect(all.kinds).toEqual(['view', 'trigger'])
        expect(all.objects.map((item) => `${item.kind}:${item.name}:${item.detail}`)).toEqual([
            'view:big_unpaid:',
            'trigger:order_items_stock:AFTER INSERT',
            'trigger:products_price_history:BEFORE UPDATE OF price',
            'view:unpaid_invoices:',
        ])
        expect(all.objects.find((item) => item.name === 'order_items_stock')?.sql).toContain('\n    UPDATE products')
        expect(db('SELECT stock FROM products WHERE id = 1')).toEqual([
            {
                stock: 47,
            },
        ])
        expect(db('SELECT product_id, old_price FROM price_history')).toEqual([
            {
                product_id: 1,
                old_price: 199,
            },
        ])
        expect(db('SELECT name FROM big_unpaid')).toEqual([
            {
                name: 'Alice Example',
            },
        ])
    })

    it('replaces objects others depend on, renames them and keeps the old one when the new one fails', async () => {
        await run({
            action: 'replace',
            kind: 'view',
            key: 'unpaid_invoices',
            sql: 'CREATE VIEW unpaid_invoices AS SELECT i.id, i.total, c.name, 1 AS flagged FROM invoices i '
                + 'JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id WHERE i.paid_at IS NULL',
        })
        await run({
            action: 'replace',
            kind: 'trigger',
            key: 'order_items_stock',
            sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON order_items BEGIN '
                + 'UPDATE products SET stock = stock - 2 * NEW.quantity WHERE id = NEW.product_id; END',
        })
        await run({
            action: 'replace',
            kind: 'view',
            key: 'big_unpaid',
            sql: 'CREATE VIEW large_unpaid AS SELECT * FROM unpaid_invoices WHERE total > 100',
        })

        const failed = [
            await change({
                action: 'replace',
                kind: 'trigger',
                key: 'order_items_stock',
                sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON no_such_table BEGIN SELECT 1; END',
            }),
            await change({
                action: 'replace',
                kind: 'view',
                key: 'large_unpaid',
                sql: 'CREATE VIEW unpaid_invoices AS SELECT 1 AS id',
            }),
        ]

        db('INSERT INTO order_items VALUES (1, 2, 1)')

        expect(failed.map((response) => response.statusCode)).toEqual([400, 400])
        expect(failed[1].json().error).toContain('already exists')
        expect((await listed()).objects.map((item) => item.name)).toEqual([
            'large_unpaid',
            'order_items_stock',
            'products_price_history',
            'unpaid_invoices',
        ])
        expect(db('SELECT flagged FROM large_unpaid')).toEqual([
            {
                flagged: 1,
            },
        ])
        expect(db('SELECT stock FROM products WHERE id = 2')).toEqual([
            {
                stock: 18,
            },
        ])
    })

    it('refuses more than one statement and other kinds of objects', async () => {
        const responses = [
            await change({
                action: 'create',
                kind: 'view',
                sql: 'CREATE VIEW v1 AS SELECT 1; CREATE TABLE sneaky (id INTEGER)',
            }),
            await change({
                action: 'create',
                kind: 'trigger',
                sql: 'CREATE TRIGGER t1 AFTER INSERT ON orders BEGIN SELECT 1; END; DROP TABLE customers',
            }),
            await change({
                action: 'create',
                kind: 'procedure',
                sql: 'CREATE PROCEDURE p() BEGIN SELECT 1; END',
            }),
        ]

        expect(responses.map((response) => response.statusCode)).toEqual([400, 400, 400])
        expect(db('SELECT name FROM sqlite_schema WHERE name IN (\'sneaky\', \'v1\', \'t1\', \'customers\')'))
            .toEqual([
                {
                    name: 'customers',
                },
            ])
    })

    it('drops every object after typing its name', async () => {
        for (const item of (await listed()).objects) {
            await run({
                action: 'drop',
                kind: item.kind,
                key: item.key,
            })
        }

        expect((await listed()).objects).toEqual([])
    })
})
