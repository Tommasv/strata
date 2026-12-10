import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const database = 'strata_it_replace'
const context = testApp()

type Plan = {
    columns: Array<{
        table: string
        column: string
        rows: number
        serialized: number
        changed: number | null
    }>
    statements: string[]
    errors: unknown[]
}

const replace = (connection: string, body: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url: `/api/c/${connection}/db/${database}/replace`,
    headers,
    payload: {
        term: '@example.test',
        replacement: '@mysite.test',
        ...body,
    },
})

const serialized = 's:24:"customer1@example.test";'

beforeAll(async () => {
    await createDatabase(database)
    await createPgDatabase(database)
    await query(`UPDATE ${database}.customers SET notes = ?, email = 'UPPER@EXAMPLE.TEST' WHERE id = 2`, [serialized])
    await pgQuery('UPDATE customers SET notes = $1 WHERE id = 2', [serialized], database)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropPgDatabase(database)
})

describe('find and replace', () => {
    it('previews, then replaces case-sensitively and leaves serialized PHP alone in MariaDB', async () => {
        const [{ total }] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.customers WHERE email LIKE BINARY '%@example.test'`)
        const preview = await replace('it', {
            preview: true,
        })
        const plan = preview.json() as Plan
        const unconfirmed = await replace('it', {})
        const readOnly = await replace('ro', {
            confirmText: database,
        })
        const same = await replace('it', {
            replacement: '@example.test',
            preview: true,
        })
        const done = await replace('it', {
            confirmText: database,
        })
        const result = done.json() as Plan
        const [after] = await query<{
            old: number
            upper: number
            note: string
        }>(`SELECT (SELECT COUNT(*) FROM ${database}.customers WHERE email LIKE BINARY '%@example.test') AS old,
            (SELECT COUNT(*) FROM ${database}.customers WHERE email = 'UPPER@EXAMPLE.TEST') AS upper,
            (SELECT notes FROM ${database}.customers WHERE id = 2) AS note`)

        expect(preview.statusCode, preview.body).toBe(200)
        expect(plan.columns).toContainEqual({
            table: 'customers',
            column: 'email',
            rows: Number(total),
            serialized: 0,
            changed: null,
        })
        expect(plan.columns).toContainEqual(expect.objectContaining({
            column: 'notes',
            rows: 0,
            serialized: 1,
        }))
        expect(plan.statements.join('\n')).toContain('REPLACE(`email`, \'@example.test\', \'@mysite.test\')')
        expect(unconfirmed.statusCode).toBe(409)
        expect(readOnly.statusCode).toBe(403)
        expect(same.statusCode).toBe(400)
        expect(done.statusCode, done.body).toBe(200)
        expect(result.columns.find((column) => column.column === 'email')?.changed).toBe(Number(total))
        expect(Number(after.old)).toBe(0)
        expect(Number(after.upper)).toBe(1)
        expect(after.note).toBe(serialized)
    })

    it('replaces in PostgreSQL in one transaction', async () => {
        const done = await replace('pg', {
            confirmText: database,
            tables: ['customers'],
        })
        const unknown = await replace('pg', {
            tables: ['nowhere'],
            preview: true,
        })
        const [after] = await pgQuery<{
            old: string
            note: string
        }>(`SELECT (SELECT count(*) FROM customers WHERE email LIKE '%@example.test') AS old,
            (SELECT notes FROM customers WHERE id = 2) AS note`, [], database)

        expect(done.statusCode, done.body).toBe(200)
        expect((done.json() as Plan).columns.find((column) => column.column === 'email')?.changed)
            .toBeGreaterThan(0)
        expect(unknown.statusCode).toBe(400)
        expect(Number(after.old)).toBe(0)
        expect(after.note).toBe(serialized)
    })

    it('marks query results from one table with its primary key as editable', async () => {
        const run = (connection: string, sql: string) => context.app.inject({
            method: 'POST',
            url: `/api/c/${connection}/db/${database}/query`,
            headers,
            payload: {
                sql,
            },
        })
        const results = (await run('it', 'SELECT id, email FROM customers WHERE id < 3; SELECT email FROM customers '
            + 'LIMIT 1; SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id LIMIT 1')).json() as Array<{
            editable?: unknown
        }>
        const postgres = (await run('pg', 'SELECT * FROM customers LIMIT 2')).json() as Array<{
            editable?: unknown
        }>

        expect(results[0].editable).toEqual({
            table: 'customers',
            primaryKey: ['id'],
        })
        expect(results[1].editable).toBeUndefined()
        expect(results[2].editable).toBeUndefined()
        expect(postgres[0].editable).toEqual({
            table: 'customers',
            primaryKey: ['id'],
        })
    })
})
