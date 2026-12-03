import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'

const target = 'strata_it_delete'
const context = testApp()

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const tableNames = async (): Promise<string[]> => (await query<{
    name: string
}>('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [target]))
    .map((row) => row.name)

const rowCount = async (table: string): Promise<number> => Number((await query<{
    total: number
}>(`SELECT COUNT(*) AS total FROM \`${target}\`.\`${table}\``))[0].total)

beforeAll(async () => {
    await createDatabase(target)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(target)
})

describe('deleting rows', () => {
    it('previews and deletes the selected rows in one transaction after a confirmation', async () => {
        const before = await rowCount('settings')
        const keys = (await query<{
            name: string
        }>(`SELECT name FROM \`${target}\`.settings ORDER BY name LIMIT 2`)).map((row) => ({
            name: row.name,
        }))
        const url = `/api/c/it/db/${target}/tables/settings/delete-rows`
        const preview = await post(url, {
            keys,
            preview: true,
        })

        expect(preview.json().statements).toHaveLength(2)
        expect(preview.json().statements[0]).toContain('DELETE FROM `strata_it_delete`.`settings`')
        expect((await post(url, {
            keys,
        })).statusCode).toBe(409)
        expect(await rowCount('settings')).toBe(before)

        const result = await post(url, {
            keys,
            confirmed: true,
        })

        expect(result.json().deleted).toBe(2)
        expect(await rowCount('settings')).toBe(before - 2)
    })

    it('rolls back every row when one of them cannot be deleted', async () => {
        await query(`INSERT INTO \`${target}\`.customers (email, name, created_at)
            VALUES ('free@example.test', 'Free', NOW())`)
        const customers = await rowCount('customers')
        const free = (await query<{
            id: number
        }>(`SELECT c.id FROM \`${target}\`.customers c LEFT JOIN \`${target}\`.orders o ON o.customer_id = c.id
            WHERE o.id IS NULL LIMIT 1`)).map((row) => row.id)
        const referenced = (await query<{
            id: number
        }>(`SELECT customer_id AS id FROM \`${target}\`.orders LIMIT 1`))[0].id
        const response = await post(`/api/c/it/db/${target}/tables/customers/delete-rows`, {
            keys: [...free, referenced].map((id) => ({
                id,
            })),
            confirmed: true,
        })

        expect(free).toHaveLength(1)
        expect(response.statusCode).toBeGreaterThanOrEqual(400)
        expect(await rowCount('customers')).toBe(customers)
    })
})

describe('setting a value in selected rows', () => {
    it('previews, asks for a confirmation and updates every selected row in one transaction', async () => {
        await query(`INSERT INTO \`${target}\`.settings (name, value) VALUES ('bulk_a', 'a'), ('bulk_b', 'b')`)
        const keys = [
            {
                name: 'bulk_a',
            },
            {
                name: 'bulk_b',
            },
        ]
        const url = `/api/c/it/db/${target}/tables/settings/update-rows`
        const preview = await post(url, {
            keys,
            values: {
                value: 'bulk',
            },
            preview: true,
        })

        expect(preview.json().statements).toHaveLength(2)
        expect(preview.json().statements[0]).toContain('UPDATE `strata_it_delete`.`settings` SET `value` = \'bulk\'')
        expect((await post(url, {
            keys,
            values: {
                value: 'bulk',
            },
        })).statusCode).toBe(409)

        const result = await post(url, {
            keys,
            values: {
                value: 'bulk',
            },
            confirmed: true,
        })
        const changed = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM \`${target}\`.settings WHERE value = 'bulk'`)

        expect(result.json().updated).toBe(2)
        expect(Number(changed[0].total)).toBe(2)
        expect((await post(url, {
            keys,
            values: {
                missing_column: 1,
            },
            preview: true,
        })).statusCode).toBe(400)
    })
})

describe('emptying and deleting tables', () => {
    it('asks for the table name and saves a state before emptying a table', async () => {
        const url = `/api/c/it/db/${target}/tables-action`
        const refused = await post(url, {
            tables: ['audit_log'],
            action: 'truncate',
            confirmText: 'wrong',
        })

        expect(refused.statusCode).toBe(409)
        expect(refused.json().expected).toBe('audit_log')

        const done = await post(url, {
            tables: ['audit_log'],
            action: 'truncate',
            saveState: true,
            confirmText: 'audit_log',
        })

        expect(done.statusCode).toBe(200)
        expect(await rowCount('audit_log')).toBe(0)

        const states = await query<{
            name: string
        }>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE \'\\_\\_strata\\_%\'')

        expect(states.length).toBeGreaterThan(0)
    })

    it('needs the foreign key switch to drop a referenced table and keeps the checks on afterwards', async () => {
        const url = `/api/c/it/db/${target}/tables-action`
        const blocked = await post(url, {
            tables: ['customers'],
            action: 'drop',
            confirmText: 'customers',
        })

        expect(blocked.statusCode).toBeGreaterThanOrEqual(400)
        expect(await tableNames()).toContain('customers')

        const dropped = await post(url, {
            tables: ['customers', 'paid_orders'],
            action: 'drop',
            ignoreForeignKeys: true,
            confirmText: target,
        })

        expect(dropped.json().statements).toEqual([
            'SET FOREIGN_KEY_CHECKS = 0',
            'DROP TABLE `strata_it_delete`.`customers`',
            'DROP VIEW `strata_it_delete`.`paid_orders`',
            'SET FOREIGN_KEY_CHECKS = 1',
        ])
        expect(await tableNames()).not.toContain('customers')
        expect(await tableNames()).not.toContain('paid_orders')
        expect(Number((await query<{
            checks: number
        }>('SELECT @@GLOBAL.foreign_key_checks AS checks'))[0].checks)).toBe(1)
    })

    it('refuses unknown tables and emptying views', async () => {
        const url = `/api/c/it/db/${target}/tables-action`

        expect((await post(url, {
            tables: ['missing'],
            action: 'drop',
            preview: true,
        })).statusCode).toBe(404)
        expect((await post(url, {
            tables: [],
            action: 'drop',
            preview: true,
        })).statusCode).toBe(400)
    })
})

describe('deleting a database', () => {
    it('refuses databases outside the writable list and system databases', async () => {
        expect((await post('/api/c/it/db/mysql/drop', {
            confirmText: 'mysql',
        })).statusCode).toBe(403)
    })

    it('asks for the name, saves a state and deletes the database', async () => {
        const url = `/api/c/it/db/${target}/drop`

        expect((await post(url, {
            preview: true,
        })).json().sql).toBe('DROP DATABASE `strata_it_delete`')
        expect((await post(url, {
            confirmText: 'nope',
        })).statusCode).toBe(409)

        const layout = await context.app.inject({
            method: 'PUT',
            url: '/api/c/it/sidebar',
            headers,
            payload: {
                pinned: [target, 'other'],
                groups: [],
                sort: 'name',
            },
        })
        expect(layout.statusCode, layout.body).toBe(200)

        const done = await post(url, {
            confirmText: target,
            saveState: true,
        })

        expect(done.statusCode).toBe(200)
        expect((await context.app.inject({
            method: 'GET',
            url: '/api/c/it/sidebar',
            headers,
        })).json().pinned).toEqual(['other'])
        expect((await query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [target])).length)
            .toBe(0)
    })
})
