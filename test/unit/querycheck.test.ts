import { describe, expect, it } from 'vitest'
import type { AdvisorReport } from '../../src/advisor/types.js'
import {
    checkOptions,
    collectQueries,
    compareSets,
    givenQueries,
    planChanges,
    verdictOf,
    type QueryMeasurement,
} from '../../src/querycheck.js'
import type { HistoryEntry } from '../../src/store.js'

const entry = (id: number, sql: string, overrides: Partial<HistoryEntry> = {}): HistoryEntry => ({
    id,
    connectionId: 'local',
    database: 'shop',
    sql,
    createdAt: '2026-01-01 10:00:00',
    durationMs: 1,
    rowCount: 1,
    error: null,
    favorite: false,
    ...overrides,
})

const measured = (overrides: Partial<QueryMeasurement> = {}): QueryMeasurement => ({
    sql: 'SELECT id FROM orders WHERE status = \'new\'',
    source: 'given',
    durationMs: 10,
    runs: 3,
    examinedRows: 100,
    resultRows: 5,
    plan: [
        {
            table: 'orders',
            access: 'lookup',
        },
    ],
    error: null,
    ...overrides,
})

const options = {
    threshold: 1.5,
    minMs: 5,
}

const report = (indexSql: string | null): AdvisorReport => ({
    headline: 'Full table scan of orders',
    explain: [],
    analyze: null,
    findings: [
        {
            rule: 'full-scan',
            severity: 'high',
            table: 'orders',
            title: 'Full table scan of orders',
            detail: '',
            suggestion: indexSql === null ? null : {
                table: 'orders',
                columns: ['status'],
                indexName: 'orders_status',
                sql: indexSql,
                estimatedBytes: null,
                description: '',
            },
            rewrite: null,
            rewrittenSql: null,
        },
    ],
    parsed: true,
})

describe('query check', () => {
    it('collects favourites first, skips failed, writing, multi-statement and parametrized queries', () => {
        const queries = collectQueries([
            entry(1, 'SELECT id FROM orders WHERE id = 1'),
            entry(2, 'UPDATE orders SET status = \'paid\''),
            entry(3, 'SELECT * FROM missing', {
                error: 'Table does not exist',
            }),
            entry(4, 'SELECT 1; SELECT 2'),
            entry(5, 'SELECT id FROM orders WHERE id = ?'),
            entry(6, 'SELECT name FROM settings WHERE value = \'a ? b\'', {
                favorite: true,
            }),
            entry(7, 'select id from orders where id = 2'),
            entry(8, 'WITH paid AS (SELECT id FROM orders) SELECT count(*) FROM paid;'),
        ], 'mariadb')

        expect(queries).toEqual([
            {
                sql: 'SELECT name FROM settings WHERE value = \'a ? b\'',
                source: 'favorite',
            },
            {
                sql: 'SELECT id FROM orders WHERE id = 1',
                source: 'history',
            },
            {
                sql: 'WITH paid AS (SELECT id FROM orders) SELECT count(*) FROM paid',
                source: 'history',
            },
        ])
        expect(collectQueries([entry(1, 'SELECT id FROM orders WHERE id = $1')], 'postgres')).toEqual([])
        expect(collectQueries(Array.from({
            length: 40,
        }, (_, index) => entry(index, `SELECT ${index} AS n${index}`)), 'sqlite')).toHaveLength(30)
    })

    it('accepts only SELECT queries without placeholders as given queries', () => {
        expect(givenQueries(['SELECT 1;\nSELECT id FROM orders;', ' '])).toEqual([
            {
                sql: 'SELECT 1',
                source: 'given',
            },
            {
                sql: 'SELECT id FROM orders',
                source: 'given',
            },
        ])
        expect(() => givenQueries([''])).toThrow('at least one SELECT')
        expect(() => givenQueries(['SELECT 1; DELETE FROM orders'])).toThrow('DELETE FROM orders')
        expect(() => givenQueries(['SELECT id FROM orders WHERE id = ?'])).toThrow('without placeholders')
        expect(() => givenQueries([Array.from({
            length: 101,
        }, () => 'SELECT 1').join(';')])).toThrow('at most 100')
    })

    it('reports a table that lost its index as a worse plan', () => {
        expect(planChanges([
            {
                table: 'orders',
                access: 'lookup',
            },
            {
                table: 'customers',
                access: 'table-scan',
            },
        ], [
            {
                table: 'orders',
                access: 'table-scan',
            },
            {
                table: 'customers',
                access: 'table-scan',
            },
            {
                table: 'products',
                access: 'table-scan',
            },
        ])).toEqual(['orders: index lookup → full table scan'])
        expect(planChanges([
            {
                table: 'orders',
                access: 'table-scan',
            },
        ], [
            {
                table: 'orders',
                access: 'lookup',
            },
        ])).toEqual([])
    })

    it('decides between slower, worse plan, faster, broken and the same', () => {
        expect(verdictOf(measured(), measured({
            durationMs: 16,
        }), options)).toEqual({
            verdict: 'slower',
            ratio: 1.6,
            planChanges: [],
        })
        expect(verdictOf(measured(), measured({
            durationMs: 14,
        }), options).verdict).toBe('same')
        expect(verdictOf(measured({
            durationMs: 0.2,
        }), measured({
            durationMs: 3,
        }), options).verdict).toBe('same')
        expect(verdictOf(measured({
            durationMs: 0.1,
        }), measured({
            durationMs: 0.9,
        }), {
            threshold: 1.5,
            minMs: 0,
        }).verdict).toBe('same')
        expect(verdictOf(measured(), measured({
            durationMs: 11,
            plan: [
                {
                    table: 'orders',
                    access: 'table-scan',
                },
            ],
        }), options)).toEqual({
            verdict: 'plan',
            ratio: 1.1,
            planChanges: ['orders: index lookup → full table scan'],
        })
        expect(verdictOf(measured({
            durationMs: 30,
        }), measured(), options).verdict).toBe('faster')
        expect(verdictOf(measured(), measured({
            durationMs: null,
            error: 'Unknown column',
        }), options).verdict).toBe('broken')
        expect(verdictOf(measured({
            error: 'Unknown column',
        }), measured(), options).verdict).toBe('fixed')
        expect(verdictOf(measured({
            error: 'Unknown column',
        }), measured({
            error: 'Unknown column',
        }), options).verdict).toBe('failing')
    })

    it('puts regressions first, counts them and suggests an index only for them', () => {
        const baseline = {
            createdAt: '2026-01-01T10:00:00.000Z',
            queries: [
                measured({
                    sql: 'SELECT 1',
                }),
                measured({
                    sql: 'SELECT 2',
                }),
                measured({
                    sql: 'SELECT 3',
                }),
            ],
        }
        const checked = compareSets(baseline, [
            {
                measurement: measured({
                    sql: 'SELECT 1',
                    durationMs: 40,
                }),
                report: report('CREATE INDEX orders_status ON orders (status)'),
            },
            {
                measurement: measured({
                    sql: 'SELECT 2',
                }),
                report: report('CREATE INDEX unused ON orders (status)'),
            },
            {
                measurement: measured({
                    sql: 'SELECT 3',
                    durationMs: null,
                    error: 'Unknown table',
                }),
                report: null,
            },
        ], options)

        expect(checked.regressions).toBe(2)
        expect(checked.baselineAt).toBe(baseline.createdAt)
        expect(checked.queries.map((query) => [query.sql, query.verdict])).toEqual([
            ['SELECT 3', 'broken'],
            ['SELECT 1', 'slower'],
            ['SELECT 2', 'same'],
        ])
        expect(checked.queries[1].advice).toEqual({
            headline: 'Full table scan of orders',
            title: 'Full table scan of orders',
            indexSql: 'CREATE INDEX orders_status ON orders (status)',
        })
        expect(checked.queries[0].advice).toBeNull()
        expect(checked.queries[2].advice).toBeNull()
    })

    it('validates the threshold and the minimum difference', () => {
        expect(checkOptions(undefined, null)).toEqual(options)
        expect(checkOptions('2', 0)).toEqual({
            threshold: 2,
            minMs: 0,
        })
        expect(() => checkOptions(1, 5)).toThrow('above 1')
        expect(() => checkOptions('x', 5)).toThrow('above 1')
        expect(() => checkOptions(2, -1)).toThrow('above 1')
    })
})
