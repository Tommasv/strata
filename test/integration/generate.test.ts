import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

type Named = {
    column: string
}

const target = 'strata_it_generate'
const pgTarget = 'strata_it_pg_generate'
const context = testApp()

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const total = async (sql: string): Promise<number> => Number((await query<{
    total: number
}>(`SELECT COUNT(*) AS total FROM ${sql}`))[0].total)

const pgTotal = async (sql: string): Promise<number> => Number((await pgQuery<{
    total: string
}>(`SELECT count(*) AS total FROM ${sql}`, [], pgTarget))[0].total)

beforeAll(async () => {
    await createDatabase(target)
    await createPgDatabase(pgTarget)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(target)
    await dropPgDatabase(pgTarget)
})

describe('generating rows in MariaDB', () => {
    const url = (table: string) => `/api/c/it/db/${target}/tables/${table}/generate`

    it('previews a plan without inserting and requires a confirmation', async () => {
        const before = await total(`\`${target}\`.products`)
        const preview = await post(url('products'), {
            count: 50,
            preview: true,
        })
        const body = preview.json()

        expect(preview.statusCode).toBe(200)
        expect(body.rows).toHaveLength(5)
        expect(body.columns).toEqual(['sku', 'title', 'price'])
        expect(body.skipped.map((item: Named) => item.column)).toEqual(['id', 'price_with_vat'])
        expect(body.plan.find((item: Named) => item.column === 'sku').generator).toContain('unique')
        expect((await post(url('products'), {
            count: 50,
        })).statusCode).toBe(409)
        expect(await total(`\`${target}\`.products`)).toBe(before)
    })

    it('inserts unique values and references existing rows', async () => {
        const products = await total(`\`${target}\`.products`)
        const created = await post(url('products'), {
            count: 50,
            confirmed: true,
        })

        expect(created.json()).toEqual({
            inserted: 50,
            requested: 50,
        })
        expect(await total(`\`${target}\`.products`)).toBe(products + 50)
        expect(await total(`(SELECT DISTINCT sku FROM \`${target}\`.products) AS skus`)).toBe(products + 50)

        const orders = await total(`\`${target}\`.orders`)

        expect((await post(url('orders'), {
            count: 200,
            confirmed: true,
        })).json().inserted).toBe(200)
        expect(await total(`\`${target}\`.orders`)).toBe(orders + 200)
        expect(await total(`\`${target}\`.orders o LEFT JOIN \`${target}\`.customers c ON c.id = o.customer_id `
            + 'WHERE c.id IS NULL')).toBe(0)

        const items = await post(url('order_items'), {
            count: 30,
            confirmed: true,
        })

        expect(items.statusCode).toBe(200)
        expect(items.json().inserted).toBeGreaterThan(0)
        expect(items.json().inserted).toBeLessThanOrEqual(30)
    })

    it('rejects counts outside the limit', async () => {
        for (const count of [0, 10001, 1.5]) {
            expect((await post(url('customers'), {
                count,
                confirmed: true,
            })).statusCode).toBe(400)
        }
    })
})

describe('generating rows in PostgreSQL', () => {
    const url = (table: string) => `/api/c/pg/db/${pgTarget}/tables/${encodeURIComponent(table)}/generate`

    it('fills identity, json and schema-qualified tables', async () => {
        const customers = await pgTotal('customers')

        expect((await post(url('customers'), {
            count: 40,
            confirmed: true,
        })).json().inserted).toBe(40)
        expect(await pgTotal('customers')).toBe(customers + 40)

        const products = await post(url('products'), {
            count: 20,
            preview: true,
        })

        expect(products.json().skipped.map((item: Named) => item.column))
            .toEqual(expect.arrayContaining(['id', 'price_with_vat']))
        expect((await post(url('products'), {
            count: 20,
            confirmed: true,
        })).json().inserted).toBe(20)

        const events = await pgTotal('audit.events')

        expect((await post(url('audit.events'), {
            count: 25,
            confirmed: true,
        })).json().inserted).toBe(25)
        expect(await pgTotal('audit.events')).toBe(events + 25)
        expect(await pgTotal('audit.events e LEFT JOIN orders o ON o.id = e.order_id WHERE o.id IS NULL')).toBe(0)
    })
})
