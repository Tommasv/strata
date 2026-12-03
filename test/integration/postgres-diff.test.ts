import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const current = 'strata_it_pg_diff_current'
const desired = 'strata_it_pg_diff_desired'
const context = testApp()

type Diff = {
    changes: Array<{
        table: string
        kind: string
        details: string[]
    }>
    statements: string[]
    unchanged: number
}

const diff = async (from: string, to: string): Promise<Diff> => {
    const response = await context.app.inject({
        method: 'GET',
        url: `/api/c/pg/diff?from=${from}&to=${to}`,
        headers,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

beforeAll(async () => {
    await createPgDatabase(current)
    await createPgDatabase(desired)
    await pgQuery(`
        ALTER TABLE products ADD COLUMN weight numeric(8,3) NOT NULL DEFAULT 0;
        ALTER TABLE products ALTER COLUMN title TYPE varchar(300);
        ALTER TABLE customers ALTER COLUMN notes SET DEFAULT 'none';
        DROP INDEX orders_created_at;
        CREATE INDEX orders_created_at ON orders (created_at DESC);
        ALTER TABLE settings ADD CONSTRAINT settings_value_check CHECK (value <> '');
        DROP TABLE order_items;
        CREATE SCHEMA billing;
        CREATE TABLE billing.invoices (
            id serial PRIMARY KEY,
            order_id integer NOT NULL REFERENCES public.orders (id),
            number text UNIQUE,
            total numeric(10,2) GENERATED ALWAYS AS (0) STORED
        );
    `, [], desired)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropPgDatabase(current)
    await dropPgDatabase(desired)
})

describe('PostgreSQL schema comparison', () => {
    it('lists added, removed and changed tables with the details', async () => {
        const result = await diff(current, desired)
        const products = defined(result.changes.find((change) => change.table === 'products'))

        expect(result.changes.map((change) => [change.table, change.kind])).toEqual(expect.arrayContaining([
            ['billing.invoices', 'added'],
            ['order_items', 'removed'],
            ['products', 'changed'],
            ['settings', 'changed'],
        ]))
        expect(products.details).toEqual([
            'change column title: character varying(160) NOT NULL → character varying(300) NOT NULL',
            'add column weight',
        ])
        expect(result.statements[0]).toBe('BEGIN;')
        expect(result.statements.at(-1)).toBe('COMMIT;')
        expect(result.statements).toContain('CREATE SCHEMA IF NOT EXISTS "billing";')
        expect(result.statements).toContain('DROP TABLE "public"."order_items";')
        expect(result.statements).toContain('ALTER TABLE "public"."products" ADD COLUMN "weight" numeric(8,3) '
            + 'DEFAULT 0 NOT NULL;')
    })

    it('writes a migration that makes the schemas the same', async () => {
        const forward = await diff(current, desired)
        await pgQuery(forward.statements.join('\n'), [], current)
        const after = await diff(current, desired)

        expect(after.changes).toEqual([])
        expect(after.statements).toEqual([])
        expect(after.unchanged).toBeGreaterThan(5)

        const backward = await diff(current, 'strata_it_pg_missing')
            .catch(() => null)

        expect(backward).toBeNull()
    })

    it('compares a database with itself without changes', async () => {
        const same = await diff(desired, desired)

        expect(same.changes).toEqual([])
    })
})
