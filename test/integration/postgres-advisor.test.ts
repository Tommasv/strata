import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_advisor'
const context = testApp()
const base = `/api/c/pg/db/${database}`

type Report = {
    explain: Array<{
        table: string | null
        type: string | null
        key: string | null
        access: string | null
        actualRows: number | null
        extra: string
    }>
    analyze: {
        durationMs: number
        resultRows: number
        examinedRows: number
    } | null
    findings: Array<{
        rule: string
        severity: string
        table: string | null
        title: string
        detail: string
        suggestion: {
            sql: string
            indexName: string
        } | null
        rewrittenSql: string | null
    }>
    parsed: boolean
}

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const advise = async (sql: string, analyze = false): Promise<Report> => {
    const response = await post(`${base}/advisor`, {
        sql,
        analyze,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

const finding = (report: Report, rule: string) => defined(report.findings.find((item) => item.rule === rule))

beforeAll(async () => {
    await createPgDatabase(database)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropPgDatabase(database)
})

describe('PostgreSQL advisor', () => {
    it('finds a sequential scan and suggests a PostgreSQL index', async () => {
        const report = await advise('SELECT id, total FROM orders WHERE status = \'paid\'')
        const scan = finding(report, 'full-table-scan')

        expect(report.parsed).toBe(true)
        expect(report.explain.find((row) => row.table === 'orders')).toMatchObject({
            type: 'Seq Scan',
            access: 'table-scan',
        })
        expect(scan.detail).toContain('PostgreSQL reads every row')
        expect(scan.suggestion?.sql).toBe('CREATE INDEX "idx_orders_status" ON "public"."orders" ("status");')
    })

    it('reports foreign keys without an index for joins and parent deletes', async () => {
        const join = await advise('SELECT c.name, o.total FROM customers c JOIN orders o ON o.customer_id = c.id '
            + 'WHERE c.id = 42')
        const removal = await advise('DELETE FROM orders WHERE id = 7')
        const lookup = finding(join, 'foreign-key-without-index')
        const cascade = removal.findings.filter((item) => item.rule === 'foreign-key-without-index')

        expect(lookup.title).toBe('Foreign key orders_customer_id_fkey on orders (customer_id) has no index')
        expect(lookup.detail).toContain('does not create indexes for foreign keys automatically')
        expect(join.findings.map((item) => item.suggestion?.sql)).toContain(
            'CREATE INDEX "idx_orders_customer_id" ON "public"."orders" ("customer_id");',
        )
        expect(cascade.map((item) => item.table)).toEqual(['audit.events'])
        expect(cascade[0].detail).toContain('Every DELETE on orders looks up referencing rows in audit.events')
        expect(cascade[0].suggestion?.sql).toBe('CREATE INDEX "idx_audit_events_order_id" ON "audit"."events" '
            + '("order_id");')
    })

    it('measures a query with EXPLAIN ANALYZE inside a read-only transaction', async () => {
        const report = await advise('SELECT count(*) FROM orders WHERE status = \'paid\'', true)
        const deleting = await advise('DELETE FROM orders WHERE status = \'paid\'', true)

        expect(report.analyze).toMatchObject({
            resultRows: 1,
            examinedRows: 20000,
        })
        expect(report.explain.find((row) => row.table === 'orders')?.actualRows).toBe(5000)
        expect(deleting.analyze).toBeNull()
        expect(Number((await pgQuery<{
            total: string
        }>('SELECT count(*) AS total FROM orders', [], database))[0].total)).toBe(20000)
    })

    it('recognises sorting, correlated subqueries and tables in other schemas', async () => {
        const sorted = await advise('SELECT * FROM customers ORDER BY name LIMIT 10')
        const correlated = await advise('SELECT o.id, (SELECT count(*) FROM order_items i WHERE i.order_id = o.id '
            + 'AND i.quantity > 1) FROM orders o WHERE o.total > 100')
        const schema = await advise('SELECT e.message FROM audit.events e JOIN orders o ON o.id = e.order_id '
            + 'WHERE o.reference = \'R00000042\'')

        expect(finding(sorted, 'filesort').title).toBe('Sorting without an index')
        expect(finding(correlated, 'dependent-subquery').detail).toContain('SubPlan')
        expect(schema.explain.some((row) => row.table === 'e')).toBe(true)
        expect(finding(schema, 'foreign-key-without-index').table).toBe('audit.events')
    })

    it('tries a suggested index, shows the new plan and removes it again', async () => {
        const sql = 'SELECT id, total FROM orders WHERE reference = \'R00000042\''
        const indexSql = 'CREATE INDEX "idx_orders_reference" ON "public"."orders" ("reference");'
        const tried = await post(`${base}/advisor/try`, {
            sql,
            indexSql,
        })
        const arbitrary = await post(`${base}/advisor/try`, {
            sql,
            indexSql: 'DROP TABLE orders',
        })

        expect(tried.statusCode, tried.body).toBe(200)
        expect(tried.json()).toMatchObject({
            table: 'orders',
            indexName: 'idx_orders_reference',
        })
        expect((tried.json().report as Report).findings.map((item) => item.rule)).not.toContain('full-table-scan')
        expect(arbitrary.statusCode).toBe(400)

        const dropped = await post(`${base}/advisor/drop-index`, {
            table: 'orders',
            indexName: 'idx_orders_reference',
        })
        const missing = await post(`${base}/advisor/drop-index`, {
            table: 'orders',
            indexName: 'orders_pkey_missing',
        })

        expect(dropped.statusCode).toBe(200)
        expect(missing.statusCode).toBe(404)
        expect(await pgQuery('SELECT 1 FROM pg_indexes WHERE indexname = \'idx_orders_reference\'', [], database))
            .toEqual([])
    })

    it('asks for sample values and a single statement', async () => {
        const placeholder = await post(`${base}/advisor`, {
            sql: 'SELECT * FROM orders WHERE id = $1',
        })
        const several = await post(`${base}/advisor`, {
            sql: 'SELECT 1; SELECT 2',
        })
        const ddl = await post(`${base}/advisor`, {
            sql: 'DROP TABLE orders',
        })

        expect(placeholder.json().error).toContain('$1 placeholders')
        expect(several.json().error).toContain('exactly one statement')
        expect(ddl.statusCode).toBe(400)
    })

    it('measures a tried index before and after', async () => {
        const sql = 'SELECT id, total FROM orders WHERE reference = \'R00000042\''
        const tried = await post(`${base}/advisor/try`, {
            sql,
            indexSql: 'CREATE INDEX "idx_orders_reference" ON "public"."orders" ("reference");',
            measure: true,
        })
        const result = tried.json()

        expect(tried.statusCode, tried.body).toBe(200)
        expect(result.measureError).toBeNull()
        expect(result.before.examinedRows).toBe(20000)
        expect(result.after.examinedRows).toBe(1)
        expect(result.after.resultRows).toBe(1)
        expect((await post(`${base}/advisor/drop-index`, {
            table: 'orders',
            indexName: 'idx_orders_reference',
        })).statusCode).toBe(200)
    })

    it('rewrites NOT IN as NOT EXISTS and finds the different rows when the subquery returns NULL', async () => {
        await pgQuery('CREATE TABLE blocked (customer_id integer NULL)', [], database)
        await pgQuery('INSERT INTO blocked VALUES (1), (2)', [], database)
        const sql = 'SELECT id FROM customers WHERE id NOT IN (SELECT customer_id FROM blocked)'
        const rewrite = defined(finding(await advise(sql), 'not-in-subquery').rewrittenSql)
        const check = async () => (await post(`${base}/advisor/check-rewrite`, {
            sql,
            rewrite,
        })).json()

        expect(rewrite).toBe('SELECT "id" FROM "customers" WHERE NOT EXISTS (SELECT 1 FROM "blocked" WHERE '
            + '"blocked"."customer_id" = "customers"."id")')
        expect(await check()).toMatchObject({
            same: true,
            sameOrder: null,
        })

        await pgQuery('INSERT INTO blocked VALUES (NULL)', [], database)

        expect(await check()).toMatchObject({
            same: false,
            original: {
                rows: 0,
            },
            difference: {
                query: 'rewrite',
                columns: ['id'],
            },
        })
        await pgQuery('DROP TABLE blocked', [], database)
    })

    it('checks the measured queries after a migration that drops an index and a column', async () => {
        const check = (path: string, payload: unknown = {}) => post(`${base}/query-check/${path}`, payload)
        await pgQuery('ALTER TABLE orders ADD COLUMN legacy_note text', [], database)

        expect((await check('baseline', {
            queries: ['SELECT id FROM orders; UPDATE orders SET total = 0'],
        })).statusCode).toBe(400)

        const baseline = await check('baseline', {
            queries: [
                'SELECT id, total FROM orders WHERE created_at = \'2024-02-03 00:00:00\';'
                + 'SELECT legacy_note FROM orders WHERE id = 5;'
                + 'SELECT value FROM settings WHERE name = \'theme\'',
            ],
        })

        expect(baseline.statusCode, baseline.body).toBe(200)
        expect(baseline.json().baseline.queries.map((query: {
            error: string | null
        }) => query.error)).toEqual([null, null, null])

        await pgQuery('DROP INDEX orders_created_at', [], database)
        await pgQuery('ALTER TABLE orders DROP COLUMN legacy_note', [], database)

        const compared = await check('compare', {
            minMs: 0,
        })
        const report = compared.json().report as {
            regressions: number
            queries: Array<{
                sql: string
                verdict: string
                planChanges: string[]
                advice: {
                    indexSql: string | null
                } | null
                after: {
                    error: string | null
                }
            }>
        }
        const bySql = (part: string) => defined(report.queries.find((query) => query.sql.includes(part)))

        expect(compared.statusCode, compared.body).toBe(200)
        expect(report.regressions).toBe(2)
        expect(bySql('legacy_note')).toMatchObject({
            verdict: 'broken',
        })
        expect(bySql('legacy_note').after.error).toContain('legacy_note')
        expect(['slower', 'plan']).toContain(bySql('created_at').verdict)
        expect(bySql('created_at').planChanges).toHaveLength(1)
        expect(bySql('created_at').planChanges[0]).toMatch(/^orders: .* → full table scan$/)
        expect(bySql('created_at').advice?.indexSql).toContain('created_at')
        expect(bySql('settings').verdict).toBe('same')
        expect((await context.app.inject({
            method: 'GET',
            url: `${base}/query-check`,
            headers,
        })).json().report.regressions).toBe(2)

        await pgQuery('CREATE INDEX orders_created_at ON orders (created_at)', [], database)
    })
})
