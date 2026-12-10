import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseConfigDocument } from '../../src/config.js'
import { dropDatabase, headers, host, query, testApp, testConfig } from './helpers.js'

const database = 'strata_it_objects'
const base = `/api/c/it/db/${database}/objects`
const users = ['strata_it_reader', 'strata_it_runner', 'strata_it_viewer', 'strata_it_writer']

const extra = parseConfigDocument(`
connections:
${users.map((user) => `    - id: ${user.replace('strata_it_', '')}
      host: ${host}
      user: ${user}
      password: secret
      mode: ${user === 'strata_it_writer' ? 'readWrite' : 'readOnly'}
      writable: ['strata_it_*']`).join('\n')}
`).connections
const context = testApp({
    connections: [...testConfig().connections, ...extra],
})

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
        hiddenBecause: string | null
    }>
}

const get = (url: string) => context.app.inject({
    method: 'GET',
    url,
    headers,
})

const post = (url: string, payload: unknown) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const listed = async (connection = 'it'): Promise<Listed> => {
    const response = await get(`/api/c/${connection}/db/${database}/objects`)

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as Listed
}

const change = (payload: Record<string, unknown>, connection = 'it') => post(
    `/api/c/${connection}/db/${database}/objects`,
    {
        change: payload,
        confirmed: true,
        confirmText: payload.key,
    },
)

const run = async (payload: Record<string, unknown>, connection = 'it') => {
    const response = await change(payload, connection)

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as {
        sql: string
        statements: string[]
    }
}

const inTurn = async (payloads: Array<Record<string, unknown>>, connection = 'it') => {
    const responses = []

    for (const payload of payloads) {
        responses.push(await change(payload, connection))
    }

    return responses
}

const db = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
    query<T>(sql.replaceAll('$db', `\`${database}\``))

const names = async (kind?: string): Promise<string[]> => (await listed()).objects
    .filter((item) => kind === undefined || item.kind === kind).map((item) => item.name)

beforeAll(async () => {
    await dropDatabase(database)

    for (const user of users) {
        await query(`DROP USER IF EXISTS '${user}'@'%'`)
        await query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'secret'`)
    }

    await query(`CREATE DATABASE \`${database}\``)

    for (const statement of [
        'CREATE TABLE $db.customers (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, vip TINYINT NOT NULL DEFAULT 0)',
        'CREATE TABLE $db.products (id INT PRIMARY KEY, price DECIMAL(10,2) NOT NULL, stock INT NOT NULL)',
        'CREATE TABLE $db.orders (id INT PRIMARY KEY, customer_id INT NOT NULL, status VARCHAR(20) NOT NULL)',
        'CREATE TABLE $db.order_items (order_id INT NOT NULL, product_id INT NOT NULL, quantity INT NOT NULL)',
        'CREATE TABLE $db.invoices (id INT PRIMARY KEY, order_id INT NOT NULL, total DECIMAL(10,2) NOT NULL, '
            + 'paid_at DATETIME NULL)',
        'CREATE TABLE $db.carts (id INT PRIMARY KEY, updated_at DATETIME NOT NULL)',
        'CREATE TABLE $db.price_history (product_id INT NOT NULL, old_price DECIMAL(10,2) NOT NULL)',
        'INSERT INTO $db.customers VALUES (1, \'Alice Example\', 1), (2, \'Bob Example\', 0)',
        'INSERT INTO $db.products VALUES (1, 199, 50), (2, 499, 20)',
        'INSERT INTO $db.orders VALUES (1, 1, \'new\'), (2, 2, \'paid\')',
        'INSERT INTO $db.invoices VALUES (1, 1, 398, NULL), (2, 2, 499, NOW())',
        'INSERT INTO $db.carts VALUES (1, NOW() - INTERVAL 40 DAY), (2, NOW())',
    ]) {
        await db(statement)
    }

    await db('GRANT SELECT ON $db.* TO \'strata_it_reader\'@\'%\'')
    await db('GRANT SELECT, EXECUTE ON $db.* TO \'strata_it_runner\'@\'%\'')
    await db('GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, EXECUTE ON $db.* TO \'strata_it_viewer\'@\'%\'')
    await db('GRANT SELECT, INSERT, UPDATE, DELETE, CREATE VIEW, SHOW VIEW, DROP, TRIGGER, EVENT, CREATE ROUTINE, '
        + 'ALTER ROUTINE, EXECUTE ON $db.* TO \'strata_it_writer\'@\'%\'')
})

afterAll(async () => {
    await context.close()
    await query('SET GLOBAL event_scheduler = OFF')
    await dropDatabase(database)

    for (const user of users) {
        await query(`DROP USER IF EXISTS '${user}'@'%'`)
    }
})

describe('database objects on MariaDB', () => {
    it('creates every kind of object and each one does its job', async () => {
        await run({
            action: 'create',
            kind: 'view',
            sql: '-- invoices nobody paid yet\nCREATE VIEW unpaid_invoices AS SELECT i.id, i.total, c.name '
                + 'FROM invoices i JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id '
                + 'WHERE i.paid_at IS NULL; -- done',
        })
        await run({
            action: 'create',
            kind: 'trigger',
            sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON order_items FOR EACH ROW '
                + 'UPDATE products SET stock = stock - NEW.quantity WHERE id = NEW.product_id;',
        })
        await run({
            action: 'create',
            kind: 'trigger',
            sql: 'DELIMITER //\nCREATE TRIGGER products_price_history BEFORE UPDATE ON products FOR EACH ROW\n'
                + 'BEGIN\n    IF NEW.price <> OLD.price THEN\n'
                + '        INSERT INTO price_history VALUES (OLD.id, OLD.price);\n    END IF;\nEND //\nDELIMITER ;',
        })
        await run({
            action: 'create',
            kind: 'procedure',
            sql: 'CREATE PROCEDURE close_orders(IN wanted VARCHAR(20))\nBEGIN\n'
                + '    UPDATE orders SET status = \'closed\' WHERE status = wanted;\n'
                + '    SELECT ROW_COUNT() AS closed;\nEND',
        })
        await run({
            action: 'create',
            kind: 'function',
            sql: 'CREATE FUNCTION price_with_vat(price DECIMAL(10,2)) RETURNS DECIMAL(10,2) DETERMINISTIC '
                + 'RETURN ROUND(price * 1.21, 2)',
        })
        await run({
            action: 'create',
            kind: 'event',
            sql: 'CREATE EVENT purge_old_carts ON SCHEDULE EVERY 1 SECOND '
                + 'DO DELETE FROM carts WHERE updated_at < NOW() - INTERVAL 30 DAY',
        })
        await query('SET GLOBAL event_scheduler = ON')

        await db('INSERT INTO $db.order_items VALUES (1, 1, 3)')
        await db('UPDATE $db.products SET price = 249 WHERE id = 1')
        await db('CALL $db.close_orders(\'paid\')')
        await sleep(2500)

        const all = await listed()

        expect(all.notes).toEqual([])
        expect(all.objects.map((item) => `${item.kind}:${item.name}`)).toEqual([
            'procedure:close_orders',
            'trigger:order_items_stock',
            'function:price_with_vat',
            'trigger:products_price_history',
            'event:purge_old_carts',
            'view:unpaid_invoices',
        ])
        expect(all.objects.find((item) => item.name === 'products_price_history')).toMatchObject({
            table: 'products',
            detail: 'BEFORE UPDATE',
        })
        expect(all.objects.every((item) => item.sql !== null && item.hiddenBecause === null)).toBe(true)
        expect(await db('SELECT stock FROM $db.products WHERE id = 1')).toEqual([
            {
                stock: 47,
            },
        ])
        expect(await db('SELECT product_id, old_price FROM $db.price_history')).toEqual([
            {
                product_id: 1,
                old_price: '199.00',
            },
        ])
        expect(await db('SELECT name FROM $db.unpaid_invoices')).toEqual([
            {
                name: 'Alice Example',
            },
        ])
        expect(await db('SELECT $db.price_with_vat(100) AS value')).toEqual([
            {
                value: '121.00',
            },
        ])
        expect(await db('SELECT status FROM $db.orders ORDER BY id')).toEqual([
            {
                status: 'new',
            },
            {
                status: 'closed',
            },
        ])
        expect(await db('SELECT id FROM $db.carts')).toEqual([
            {
                id: 2,
            },
        ])
    })

    it('replaces every kind in place and keeps the old one when the new one fails', async () => {
        const replaced = await run({
            action: 'replace',
            kind: 'function',
            key: 'price_with_vat',
            sql: 'CREATE FUNCTION price_with_vat(price DECIMAL(10,2)) RETURNS DECIMAL(10,2) DETERMINISTIC '
                + 'RETURN ROUND(price * 1.15, 2)',
        })

        await run({
            action: 'replace',
            kind: 'view',
            key: 'unpaid_invoices',
            sql: 'CREATE VIEW unpaid_invoices AS SELECT i.id, i.total FROM invoices i WHERE i.paid_at IS NULL',
        })
        await run({
            action: 'replace',
            kind: 'event',
            key: 'purge_old_carts',
            sql: 'CREATE EVENT purge_old_carts ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM carts',
        })
        await run({
            action: 'replace',
            kind: 'procedure',
            key: 'close_orders',
            sql: 'CREATE PROCEDURE close_orders() SELECT 1',
        })
        await run({
            action: 'replace',
            kind: 'trigger',
            key: 'order_items_stock',
            sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON order_items FOR EACH ROW '
                + 'UPDATE products SET stock = stock - 2 * NEW.quantity WHERE id = NEW.product_id',
        })

        const broken = await inTurn([
            {
                action: 'replace',
                kind: 'view',
                key: 'unpaid_invoices',
                sql: 'CREATE VIEW unpaid_invoices AS SELECT missing_column FROM invoices',
            },
            {
                action: 'replace',
                kind: 'trigger',
                key: 'order_items_stock',
                sql: 'CREATE TRIGGER order_items_stock AFTER INSERT ON no_such_table FOR EACH ROW SET @x = 1',
            },
            {
                action: 'replace',
                kind: 'procedure',
                key: 'close_orders',
                sql: 'CREATE PROCEDURE close_orders() BEGIN SELEC 1; END',
            },
        ])
        const after = await listed()

        expect(replaced.statements).toEqual(['CREATE OR REPLACE FUNCTION price_with_vat(price DECIMAL(10,2)) '
            + 'RETURNS DECIMAL(10,2) DETERMINISTIC RETURN ROUND(price * 1.15, 2)'])
        expect(await db('SELECT $db.price_with_vat(100) AS value')).toEqual([
            {
                value: '115.00',
            },
        ])
        expect(after.objects.find((item) => item.name === 'purge_old_carts')?.detail).toBe('every 1 day · disabled')
        expect(after.objects.find((item) => item.name === 'unpaid_invoices')?.sql).not.toContain('customers')
        expect(broken.map((response) => response.statusCode)).toEqual([400, 400, 400])
        expect(after.objects.map((item) => item.name)).toEqual([
            'close_orders',
            'order_items_stock',
            'price_with_vat',
            'products_price_history',
            'purge_old_carts',
            'unpaid_invoices',
        ])
        expect(after.objects.find((item) => item.name === 'order_items_stock')?.sql).toContain('2 * NEW.quantity')
    })

    it('renames objects and moves a trigger to another table without leaving the old one behind', async () => {
        await run({
            action: 'replace',
            kind: 'view',
            key: 'unpaid_invoices',
            sql: 'CREATE VIEW open_invoices AS SELECT id FROM invoices WHERE paid_at IS NULL',
        })
        await run({
            action: 'replace',
            kind: 'trigger',
            key: 'order_items_stock',
            sql: 'CREATE TRIGGER order_items_stock BEFORE INSERT ON orders FOR EACH ROW SET NEW.status = '
                + 'LOWER(NEW.status)',
        })

        await run({
            action: 'create',
            kind: 'view',
            sql: 'CREATE VIEW paid_invoices AS SELECT id FROM invoices WHERE paid_at IS NOT NULL',
        })

        const clashes = await inTurn([
            {
                action: 'replace',
                kind: 'view',
                key: 'open_invoices',
                sql: 'CREATE VIEW paid_invoices AS SELECT 1 AS id',
            },
            {
                action: 'replace',
                kind: 'view',
                key: 'open_invoices',
                sql: 'CREATE OR REPLACE VIEW paid_invoices AS SELECT 1 AS id',
            },
        ])
        const after = await listed()

        expect(clashes.map((response) => response.statusCode)).toEqual([400, 400])
        expect(clashes[0].json().error).toContain('already exists')
        expect(await db('SELECT id FROM $db.paid_invoices')).toEqual([
            {
                id: 2,
            },
        ])
        expect(await db('SELECT id FROM $db.open_invoices')).toEqual([
            {
                id: 1,
            },
        ])
        await run({
            action: 'drop',
            kind: 'view',
            key: 'paid_invoices',
        })
        expect(await names('view')).toEqual(['open_invoices'])
        expect(after.objects.find((item) => item.name === 'order_items_stock')).toMatchObject({
            table: 'orders',
            detail: 'BEFORE INSERT',
        })
    })

    it('refuses more than one statement and statements of another kind', async () => {
        const responses = await inTurn([
            {
                action: 'create',
                kind: 'view',
                sql: 'CREATE VIEW v1 AS SELECT 1; DROP TABLE customers',
            },
            {
                action: 'create',
                kind: 'procedure',
                sql: 'CREATE PROCEDURE p1() BEGIN SELECT 1; END; DROP TABLE customers',
            },
            {
                action: 'create',
                kind: 'view',
                sql: 'DELIMITER //\nCREATE VIEW v1 AS SELECT 1//\nDROP TABLE customers//',
            },
            {
                action: 'create',
                kind: 'function',
                sql: 'CREATE VIEW v1 AS SELECT 1',
            },
        ])

        expect(responses.map((response) => response.statusCode)).toEqual([400, 400, 400, 400])
        expect(await db('SELECT COUNT(*) AS total FROM $db.customers')).toEqual([
            {
                total: 2,
            },
        ])
        expect(await names()).not.toContain('v1')
        expect(await names()).not.toContain('p1')
    })

    it('shows what a user may see and explains what MariaDB hides', async () => {
        const reader = await listed('reader')
        const runner = await listed('runner')
        const viewer = await listed('viewer')

        expect(reader.objects.map((item) => `${item.kind}:${item.name}:${item.sql === null}`))
            .toEqual(['view:open_invoices:true'])
        expect(reader.objects[0].hiddenBecause).toContain('SHOW VIEW')
        expect(reader.notes).toEqual([
            expect.stringContaining('Triggers are missing'),
            expect.stringContaining('Procedures and functions'),
            expect.stringContaining('Events are missing'),
        ])
        expect(runner.objects.filter((item) => item.kind === 'procedure' || item.kind === 'function')
            .map((item) => `${item.name}:${item.sql === null}:${item.hiddenBecause}`)).toEqual([
            expect.stringMatching(/^close_orders:true:MariaDB shows the body/),
            expect.stringMatching(/^price_with_vat:true:MariaDB shows the body/),
        ])
        expect(runner.notes).toHaveLength(2)
        expect(viewer.notes).toEqual([])
        expect(viewer.objects.map((item) => item.name)).toEqual((await listed()).objects.map((item) => item.name))
        expect(viewer.objects.filter((item) => item.sql === null).map((item) => item.kind))
            .toEqual(['procedure', 'function'])
    })

    it('never loses an object a less privileged writer fails to replace', async () => {
        const before = await listed()
        const foreign = [
            {
                kind: 'view',
                key: 'open_invoices',
                sql: 'CREATE DEFINER=`root`@`%` VIEW open_invoices AS SELECT id, 1 AS flag FROM invoices',
            },
            {
                kind: 'trigger',
                key: 'order_items_stock',
                sql: 'CREATE DEFINER=`root`@`%` TRIGGER order_items_stock BEFORE INSERT ON orders FOR EACH ROW '
                    + 'SET NEW.status = UPPER(NEW.status)',
            },
            {
                kind: 'procedure',
                key: 'close_orders',
                sql: 'CREATE DEFINER=`root`@`%` PROCEDURE close_orders() SELECT 2',
            },
            {
                kind: 'function',
                key: 'price_with_vat',
                sql: 'CREATE DEFINER=`root`@`%` FUNCTION price_with_vat(price DECIMAL(10,2)) RETURNS DECIMAL(10,2) '
                    + 'DETERMINISTIC RETURN price',
            },
            {
                kind: 'event',
                key: 'purge_old_carts',
                sql: 'CREATE DEFINER=`root`@`%` EVENT purge_old_carts ON SCHEDULE EVERY 2 DAY DO SELECT 1',
            },
        ]
        const refused = await inTurn(foreign.map((item) => ({
            action: 'replace',
            ...item,
        })), 'writer')
        const kept = await listed()
        const own = await change({
            action: 'replace',
            kind: 'view',
            key: 'open_invoices',
            sql: 'CREATE VIEW open_invoices AS SELECT id, total FROM invoices WHERE paid_at IS NULL',
        }, 'writer')
        const readOnly = await post(`/api/c/reader/db/${database}/objects`, {
            change: {
                action: 'drop',
                kind: 'view',
                key: 'open_invoices',
            },
            confirmText: 'open_invoices',
        })

        expect(refused.map((response) => response.statusCode)).toEqual([400, 400, 400, 400, 400])
        expect(refused.map((response) => response.json().error)).toEqual(Array(5).fill(
            expect.stringContaining('Remove the DEFINER clause'),
        ))
        expect(kept.objects).toEqual(before.objects)
        expect(own.statusCode, own.body).toBe(200)
        expect((await listed()).objects.find((item) => item.name === 'open_invoices')?.sql)
            .toContain('DEFINER=`strata_it_writer`@`%`')
        expect(readOnly.statusCode).toBe(403)
    })

    it('drops every kind after typing its name', async () => {
        const unconfirmed = await post(base, {
            change: {
                action: 'drop',
                kind: 'view',
                key: 'open_invoices',
            },
            confirmed: true,
        })

        expect(unconfirmed.statusCode).toBe(409)

        for (const item of (await listed()).objects) {
            await run({
                action: 'drop',
                kind: item.kind,
                key: item.key,
            })
        }

        expect(await names()).toEqual([])
    })
})
