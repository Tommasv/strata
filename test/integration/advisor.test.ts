import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'

const database = 'strata_it_advisor'
const context = testApp()
const base = `/api/c/it/db/${database}`

type Finding = {
    rule: string
    severity: string
    table: string | null
    suggestion: {
        sql: string
        columns: string[]
        indexName: string
        estimatedBytes: number | null
    } | null
    rewrite: string | null
    rewrittenSql: string | null
}

type Report = {
    headline: string | null
    explain: Array<{
        table: string
        type: string
        key: string | null
        extra: string
    }>
    analyze: {
        resultRows: number
        examinedRows: number
    } | null
    findings: Finding[]
}

const advise = async (sql: string, analyze = false): Promise<Report> => {
    const response = await context.app.inject({
        method: 'POST',
        url: `${base}/advisor`,
        headers,
        payload: {
            sql,
            analyze,
        },
    })
    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

const rules = (report: Report): string[] => report.findings.map((finding) => finding.rule)

const post = (url: string, payload: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload,
})

const rewritten = async (sql: string, rule: string): Promise<string> =>
    defined((await advise(sql)).findings.find((finding) => finding.rule === rule)?.rewrittenSql)

const check = async (sql: string, rewrite: string) => {
    const response = await post(`${base}/advisor/check-rewrite`, {
        sql,
        rewrite,
    })
    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

beforeAll(async () => {
    await createDatabase(database)
    await query(`ANALYZE TABLE ${database}.orders, ${database}.customers, ${database}.order_items`)
    await query(`ALTER TABLE ${database}.customers ADD INDEX customers_country (country),
        ADD INDEX customers_country_created (country, created_at), ADD INDEX customers_email (email)`)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
})

describe('query advisor', () => {
    it('explains a full table scan and proposes an index as a ready statement', async () => {
        const report = await advise('SELECT * FROM orders WHERE status = \'paid\' AND customer_id > 10 ORDER BY total')
        const scan = report.findings.find((finding) => finding.rule === 'full-table-scan')

        expect(report.explain[0].type).toBe('ALL')
        expect(scan?.severity).toBe('high')
        expect(scan?.suggestion?.sql).toBe(
            'ALTER TABLE `orders` ADD INDEX `idx_orders_status_customer_id` (`status`, `customer_id`);',
        )
        expect(scan?.suggestion?.estimatedBytes).toBeGreaterThan(0)
    })

    it('verifies the suggestion by trying the index and removing it again', async () => {
        const sql = 'SELECT id, total FROM orders WHERE status = \'paid\' AND customer_id > 10'
        const report = await advise(sql)
        const suggestion = defined(report.findings.find((finding) => finding.suggestion !== null)?.suggestion)
        const tried = await context.app.inject({
            method: 'POST',
            url: `${base}/advisor/try`,
            headers,
            payload: {
                sql,
                indexSql: suggestion.sql,
            },
        })
        const after = tried.json()

        expect(tried.statusCode).toBe(200)
        expect(after.report.explain[0].key).toBe(suggestion.indexName)
        expect(after.report.findings.map((finding: Finding) => finding.rule)).not.toContain('full-table-scan')

        const dropped = await context.app.inject({
            method: 'POST',
            url: `${base}/advisor/drop-index`,
            headers,
            payload: {
                table: after.table,
                indexName: after.indexName,
            },
        })

        expect(dropped.statusCode).toBe(200)
        expect((await advise(sql)).explain[0].type).toBe('ALL')
    })

    it('plans the index for the rewritten DATE() condition, and the rewrite then uses it', async () => {
        const original = 'SELECT id FROM orders WHERE status = \'paid\' AND DATE(created_at) = \'2024-02-03\''
        const report = await advise(original)
        const suggestion = defined(report.findings.find((finding) => finding.suggestion !== null)?.suggestion)
        const rewrite = defined(report.findings.find((finding) => finding.rule === 'function-on-column')?.rewrite)

        expect(suggestion.columns).toEqual(['status', 'created_at'])

        const tried = (await context.app.inject({
            method: 'POST',
            url: `${base}/advisor/try`,
            headers,
            payload: {
                sql: `SELECT id FROM orders WHERE status = 'paid' AND ${rewrite}`,
                indexSql: suggestion.sql,
            },
        })).json()

        expect(tried.report.explain[0].key).toBe(suggestion.indexName)
        expect(tried.report.explain[0].type).toBe('range')
        await query(`ALTER TABLE ${database}.orders DROP INDEX ${suggestion.indexName}`)
    })

    it('refuses to run anything but an advisor index statement as a trial', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: `${base}/advisor/try`,
            headers,
            payload: {
                sql: 'SELECT 1',
                indexSql: 'ALTER TABLE `orders` ADD INDEX `x` (`id`); DROP TABLE orders;',
            },
        })

        expect(response.statusCode).toBe(400)
    })

    it('finds a join without index', async () => {
        const report = await advise(`
            SELECT o.reference, a.message FROM orders o JOIN audit_log a ON a.order_id = o.id WHERE o.id < 50
        `)
        await query(`INSERT INTO ${database}.audit_log (order_id, message)
            SELECT seq, 'x' FROM ${database}.seq_1_to_3000`)
        const busy = await advise(`
            SELECT o.reference, a.message FROM orders o JOIN audit_log a ON a.order_id = o.id WHERE o.id < 50
        `)
        const join = busy.findings.find((finding) => finding.table === 'audit_log' && finding.suggestion !== null)

        expect(report.findings).toBeDefined()
        expect(join?.suggestion?.sql).toBe('ALTER TABLE `audit_log` ADD INDEX `idx_audit_log_order_id` (`order_id`);')
    })

    it('explains functions around indexed columns and offers a range rewrite', async () => {
        const report = await advise('SELECT id FROM orders WHERE DATE(created_at) = \'2024-02-03\'')
        const finding = report.findings.find((item) => item.rule === 'function-on-column')

        expect(finding?.severity).toBe('high')
        expect(finding?.rewrite).toBe(
            '`created_at` >= \'2024-02-03\' AND `created_at` < \'2024-02-03\' + INTERVAL 1 DAY',
        )
    })

    it('flags LOWER() on a case-insensitive column', async () => {
        const report = await advise('SELECT id FROM customers WHERE LOWER(email) = \'customer5@example.test\'')
        const finding = report.findings.find((item) => item.rule === 'function-on-column')

        expect(finding?.rewrite).toBe('`email` = \'customer5@example.test\'')
    })

    it('flags implicit string to number conversion', async () => {
        const report = await advise('SELECT id FROM customers WHERE email = 5')

        expect(rules(report)).toContain('implicit-conversion')
    })

    it('flags leading wildcards, large offsets, OR across columns and NOT IN subqueries', async () => {
        expect(rules(await advise('SELECT id FROM customers WHERE email LIKE \'%@example.test\'')))
            .toContain('leading-wildcard')
        expect(rules(await advise('SELECT id FROM orders ORDER BY id LIMIT 10 OFFSET 15000'))).toContain('large-offset')
        expect(rules(await advise('SELECT id FROM orders WHERE status = \'new\' OR customer_id = 5')))
            .toContain('or-across-columns')
        expect(rules(await advise('SELECT id FROM customers WHERE id NOT IN (SELECT customer_id FROM orders)')))
            .toContain('not-in-subquery')
    })

    it('flags filesort and temporary tables', async () => {
        const report = await advise('SELECT status, COUNT(*) FROM orders GROUP BY status')

        expect(rules(report)).toContain('temporary-table')
        expect(rules(await advise('SELECT id FROM orders WHERE customer_id = 7 ORDER BY total DESC')))
            .toContain('filesort')
    })

    it('flags SELECT * with wide columns and redundant indexes', async () => {
        const report = await advise('SELECT * FROM customers WHERE country = \'CZ\'')

        expect(rules(report)).toContain('select-star')
        expect(report.findings.find((item) => item.rule === 'redundant-index')?.rewrite)
            .toBe('ALTER TABLE `customers` DROP INDEX `customers_country`;')
    })

    it('measures examined versus returned rows when analysing', async () => {
        const report = await advise('SELECT id FROM orders WHERE total = 12.34', true)

        expect(report.analyze?.examinedRows).toBeGreaterThanOrEqual(20000)
        expect(rules(report)).toContain('examined-vs-returned')
    })

    it('rejects placeholders and multiple statements', async () => {
        const placeholders = await context.app.inject({
            method: 'POST',
            url: `${base}/advisor`,
            headers,
            payload: {
                sql: 'SELECT * FROM orders WHERE id = ?',
            },
        })
        const multiple = await context.app.inject({
            method: 'POST',
            url: `${base}/advisor`,
            headers,
            payload: {
                sql: 'SELECT 1; SELECT 2',
            },
        })

        expect(placeholders.json().error).toContain('placeholders')
        expect(multiple.statusCode).toBe(400)
    })

    it('never changes data when analysing', async () => {
        const [before] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.orders`)
        await advise('DELETE FROM orders WHERE status = \'new\'')
        const [after] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.orders`)

        expect(after.total).toBe(before.total)
    })

    it('sums up why a query is slow and puts the largest problem first', async () => {
        const report = await advise('SELECT * FROM orders WHERE status = \'paid\' AND total > 100 ORDER BY total')

        expect(report.headline).toMatch(/^Reads ~[\d,]+ rows of orders: no index on orders \(status, total\)$/)
        expect(report.findings[0]).toMatchObject({
            rule: 'full-table-scan',
            table: 'orders',
        })
        expect((await advise('SELECT id FROM orders WHERE id = 5')).headline).toBeNull()
    })

    it('measures the query before and after a tried index', async () => {
        const sql = 'SELECT id, total FROM orders WHERE total = 12.34 ORDER BY customer_id'
        const suggestion = defined((await advise(sql)).findings.find((finding) => finding.suggestion !== null)
            ?.suggestion)
        const tried = await post(`${base}/advisor/try`, {
            sql,
            indexSql: suggestion.sql,
            measure: true,
        })
        const result = tried.json()

        expect(tried.statusCode, tried.body).toBe(200)
        expect(result.measureError).toBeNull()
        expect(result.before.examinedRows).toBeGreaterThanOrEqual(20000)
        expect(result.after.examinedRows).toBeLessThan(100)
        expect(result.after.resultRows).toBe(result.before.resultRows)
        expect(result.before.runs).toBeGreaterThan(0)
        expect(result.before.durationMs).toBeGreaterThanOrEqual(0)

        expect((await post(`${base}/advisor/drop-index`, {
            table: result.table,
            indexName: result.indexName,
        })).statusCode).toBe(200)
    })

    it('rewrites NOT IN as NOT EXISTS and shows when the results differ because of a NULL', async () => {
        await query(`CREATE TABLE ${database}.blocked (customer_id INT NULL)`)
        await query(`INSERT INTO ${database}.blocked VALUES (1), (2)`)
        const sql = 'SELECT id, email FROM customers WHERE id NOT IN (SELECT customer_id FROM blocked) ORDER BY id'
        const rewrite = await rewritten(sql, 'not-in-subquery')

        expect(rewrite).toBe('SELECT `id`, `email` FROM `customers` WHERE NOT EXISTS (SELECT 1 FROM `blocked` WHERE '
            + '`blocked`.`customer_id` = `customers`.`id`) ORDER BY `id` ASC')
        expect(await check(sql, rewrite)).toMatchObject({
            same: true,
            sameOrder: true,
            difference: null,
            original: {
                rows: 4998,
            },
        })

        await query(`INSERT INTO ${database}.blocked VALUES (NULL)`)
        const different = await check(sql, rewrite)

        expect(different).toMatchObject({
            same: false,
            original: {
                rows: 0,
            },
            rewrite: {
                rows: 4998,
            },
            difference: {
                query: 'rewrite',
                columns: ['id', 'email'],
            },
        })
        await query(`DROP TABLE ${database}.blocked`)
    })

    it('rewrites OR across columns, correlated subqueries and functions on columns with the same rows', async () => {
        const queries = [
            ['SELECT id, total FROM orders WHERE status = \'paid\' OR customer_id = 5', 'or-across-columns'],
            ['SELECT o.id, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS items FROM orders o '
                + 'WHERE o.customer_id < 50', 'dependent-subquery'],
            ['SELECT id FROM orders WHERE DATE(created_at) = \'2025-03-01\'', 'function-on-column'],
        ]

        for (const [sql, rule] of queries) {
            const result = await check(sql, await rewritten(sql, rule))

            expect(result.same, `${rule}: ${JSON.stringify(result.difference)}`).toBe(true)
            expect(result.original.rows).toBe(result.rewrite.rows)
        }
    })

    it('checks only single SELECT statements and leaves the data alone', async () => {
        const write = await post(`${base}/advisor/check-rewrite`, {
            sql: 'SELECT id FROM orders',
            rewrite: 'DELETE FROM orders',
        })
        const two = await post(`${base}/advisor/check-rewrite`, {
            sql: 'SELECT id FROM orders',
            rewrite: 'SELECT 1; DELETE FROM orders WHERE id = 1',
        })
        const [rows] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.orders`)

        expect(write.statusCode, write.body).toBe(400)
        expect(write.json().error).toBe('The rewritten query must be a single SELECT')
        expect(two.statusCode, two.body).toBe(400)
        expect(Number(rows.total)).toBe(20000)
    })
})
