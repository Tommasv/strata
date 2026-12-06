import { describe, expect, it } from 'vitest'
import { indexName, suggestIndex } from '../../src/advisor/indexes.js'
import { buildReport, runRules } from '../../src/advisor/rules.js'
import { analyzeShape } from '../../src/advisor/shape.js'
import { examinedRowsOf } from '../../src/drivers/mariadb/explain.js'
import { defined } from '../defined.js'
import type { ExplainRow, TableStats } from '../../src/advisor/types.js'
import type { Column, Index } from '../../src/drivers/types.js'

const column = (name: string, dataType: string, extra: Partial<Column> = {}): Column => ({
    name,
    position: 0,
    dataType,
    columnType: dataType,
    nullable: false,
    defaultValue: null,
    key: '',
    extra: '',
    generated: false,
    collation: ['varchar', 'char', 'text'].includes(dataType) ? 'utf8mb4_unicode_ci' : null,
    octetLength: dataType === 'varchar' ? 400 : null,
    comment: '',
    ...extra,
})

const index = (name: string, columns: string[], cardinality: number | null = null): Index => ({
    name,
    primary: name === 'PRIMARY',
    unique: name === 'PRIMARY',
    type: 'BTREE',
    columns,
    subParts: columns.map(() => null),
    cardinality,
})

const orders: TableStats = {
    name: 'orders',
    rows: 50000,
    columns: [
        column('id', 'int'),
        column('customer_id', 'int'),
        column('status', 'varchar'),
        column('created_at', 'datetime'),
        column('note', 'text'),
    ],
    indexes: [index('PRIMARY', ['id'], 50000), index('orders_created_at', ['created_at'], 40000)],
}

const customers: TableStats = {
    name: 'customers',
    rows: 5000,
    columns: [column('id', 'int'), column('email', 'varchar'), column('country', 'char')],
    indexes: [index('PRIMARY', ['id'], 5000)],
}

const tables = new Map([
    ['orders', orders],
    ['customers', customers],
])

const resolve = (name: string): string | null => {
    const owners = [...tables.values()].filter((table) => table.columns.some((item) => item.name === name))

    return owners.length === 1 ? owners[0].name : null
}

const explainRow = (table: string, type: string, extra = '', rows = 50000): ExplainRow => ({
    id: 1,
    selectType: 'SIMPLE',
    table,
    type,
    possibleKeys: null,
    key: null,
    keyLength: null,
    ref: null,
    rows,
    filtered: null,
    extra,
    actualRows: null,
    actualFiltered: null,
    access: type === 'ALL' ? 'table-scan' : type === 'index' ? 'index-scan' : 'lookup',
    sorts: extra.includes('Using filesort'),
    temporary: extra.includes('Using temporary'),
    rescans: extra.includes('join buffer'),
    dependent: false,
})

const advise = (sql: string, explain: ExplainRow[], stats = tables) => {
    const shape = defined(analyzeShape(sql, resolve))

    return runRules({
        engine: 'mariadb',
        sql,
        shape,
        explain,
        analyze: null,
        tables: stats,
        foreignKeys: [],
        fullScanThreshold: 1000,
    })
}

describe('query shape', () => {
    it('resolves aliases, joins and predicates', () => {
        const shape = defined(analyzeShape(`
            SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id
            WHERE o.status IN ('new', 'paid') AND c.email LIKE '%@x.test' AND YEAR(o.created_at) = 2024
            ORDER BY o.created_at DESC LIMIT 20, 10
        `, resolve))

        expect(shape.tables.map((table) => table.name)).toEqual(['orders', 'customers'])
        expect(shape.joins).toEqual([
            {
                left: {
                    table: 'customers',
                    column: 'id',
                },
                right: {
                    table: 'orders',
                    column: 'customer_id',
                },
            },
        ])
        expect(shape.predicates.map((item) => [item.table, item.column, item.kind, item.functionName])).toEqual([
            ['orders', 'status', 'in', null],
            ['customers', 'email', 'like', null],
            ['orders', 'created_at', 'eq', 'YEAR'],
        ])
        expect(shape.predicates[1].leadingWildcard).toBe(true)
        expect(shape.offset).toBe(20)
        expect(shape.limit).toBe(10)
    })

    it('resolves unqualified columns through the schema', () => {
        const sql = 'SELECT 1 FROM orders, customers WHERE email = \'a\' AND status = \'b\''
        const shape = defined(analyzeShape(sql, resolve))

        expect(shape.predicates.map((item) => item.table)).toEqual(['customers', 'orders'])
    })

    it('swaps reversed comparisons', () => {
        const shape = defined(analyzeShape('SELECT 1 FROM orders WHERE 10 < customer_id', resolve))

        expect(shape.predicates[0]).toMatchObject({
            column: 'customer_id',
            kind: 'range',
        })
    })
})

describe('index suggestions', () => {
    it('orders equality columns before the range column', () => {
        const shape = defined(analyzeShape(
            'SELECT id FROM orders WHERE created_at > \'2024-01-01\' AND status = \'paid\' AND customer_id = 5',
            resolve,
        ))
        const suggestion = suggestIndex(shape, {
            ...orders,
            indexes: [index('PRIMARY', ['id'])],
        }, {
            engine: 'mariadb',
            includeJoins: false,
            includeSort: true,
        })

        expect(suggestion?.columns).toEqual(['status', 'customer_id', 'created_at'])
        expect(suggestion?.sql).toBe('ALTER TABLE `orders` ADD INDEX `idx_orders_status_customer_id_created_at` '
            + '(`status`, `customer_id`, `created_at`);')
    })

    it('adds sort columns after equality columns and prefixes text columns', () => {
        const shape = defined(analyzeShape('SELECT id FROM orders WHERE note = \'x\' ORDER BY created_at', resolve))

        expect(suggestIndex(shape, orders, {
            engine: 'mariadb',
            includeJoins: false,
            includeSort: true,
        })?.sql).toBe('ALTER TABLE `orders` ADD INDEX `idx_orders_note_created_at` (`note`(100), `created_at`);')
    })

    it('plans for the range rewrite of DATE() and YEAR()', () => {
        const shape = defined(analyzeShape(
            'SELECT id FROM orders WHERE status = \'paid\' AND DATE(created_at) = \'2024-02-03\' ORDER BY customer_id',
            resolve,
        ))
        const suggestion = suggestIndex(shape, orders, {
            engine: 'mariadb',
            includeJoins: false,
            includeSort: true,
        })

        expect(suggestion?.columns).toEqual(['status', 'created_at'])
        expect(suggestion?.description).toContain('once DATE(created_at) is rewritten as a range')
    })

    it('does not suggest an index that already exists', () => {
        const shape = defined(analyzeShape('SELECT id FROM orders WHERE created_at > \'2024-01-01\'', resolve))

        expect(suggestIndex(shape, orders, {
            engine: 'mariadb',
            includeJoins: false,
            includeSort: false,
        })).toBeNull()
    })

    it('keeps index names within 64 characters', () => {
        expect(indexName('a_very_long_table_name_for_testing', ['first_long_column', 'second_long_column']))
            .toHaveLength(64)
    })
})

describe('rules', () => {
    it('reports a full table scan with an index statement', () => {
        const findings = advise('SELECT id FROM orders WHERE status = \'paid\'', [explainRow('orders', 'ALL')])

        expect(findings[0]).toMatchObject({
            rule: 'full-table-scan',
            severity: 'high',
        })
        expect(findings[0].suggestion?.sql).toBe('ALTER TABLE `orders` ADD INDEX `idx_orders_status` (`status`);')
    })

    it('ignores small tables', () => {
        const small = new Map([
            ['orders', {
                ...orders,
                rows: 10,
            }],
        ])

        expect(advise('SELECT id FROM orders WHERE status = \'paid\'', [explainRow('orders', 'ALL', '', 10)], small)
            .map((finding) => finding.rule)).not.toContain('full-table-scan')
    })

    it('suggests the join column of the inner table', () => {
        const findings = advise('SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id', [
            explainRow('c', 'ALL', '', 5000),
            explainRow('o', 'ALL', 'Using where; Using join buffer (flat, BNL join)'),
        ])

        expect(findings.map((finding) => finding.rule)).toContain('join-without-index')
        expect(findings.find((finding) => finding.table === 'orders' && finding.suggestion !== null)?.suggestion
            ?.columns).toEqual(['customer_id'])
    })

    it('reports implicit conversion and join collation mismatch', () => {
        const mismatched = new Map(tables)
        mismatched.set('customers', {
            ...customers,
            columns: [column('id', 'varchar', {
                collation: 'utf8mb4_bin',
            })],
        })
        const sql = 'SELECT 1 FROM orders o JOIN customers c ON c.id = o.status WHERE o.status = 5'
        const shape = defined(analyzeShape(sql, resolve))
        const rules = runRules({
            engine: 'mariadb',
            sql,
            shape,
            explain: [],
            analyze: null,
            tables: mismatched,
            foreignKeys: [],
            fullScanThreshold: 1000,
        }).map((finding) => finding.rule)

        expect(rules).toContain('implicit-conversion')
        expect(rules).toContain('join-type-mismatch')
    })

    it('puts the problem that reads the most rows first and sums it up in one sentence', () => {
        const sql = 'SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = \'paid\' '
            + 'AND c.country = \'CZ\''
        const report = buildReport({
            engine: 'mariadb',
            sql,
            shape: defined(analyzeShape(sql, resolve)),
            explain: [explainRow('customers', 'ALL', '', 5000), explainRow('orders', 'ALL', '', 50000)],
            analyze: null,
            tables,
            foreignKeys: [],
            fullScanThreshold: 1000,
        }, true)

        expect(report.findings.slice(0, 2).map((finding) => finding.table)).toEqual(['orders', 'customers'])
        expect(report.headline).toMatch(/^Reads ~50,000 rows of orders: no index on orders \(status/)
        expect(buildReport({
            engine: 'mariadb',
            sql: 'SELECT id FROM orders WHERE id = 1',
            shape: defined(analyzeShape('SELECT id FROM orders WHERE id = 1', resolve)),
            explain: [explainRow('orders', 'const', '', 1)],
            analyze: null,
            tables,
            foreignKeys: [],
            fullScanThreshold: 1000,
        }, true).headline).toBeNull()
    })

    it('orders findings by severity and removes duplicate suggestions', () => {
        const findings = advise('SELECT * FROM orders WHERE status = \'paid\' ORDER BY id LIMIT 5 OFFSET 5000', [
            explainRow('orders', 'ALL', 'Using where; Using filesort'),
        ])
        const severities = findings.map((finding) => finding.severity)
        const statements = findings.map((finding) => finding.suggestion?.sql).filter((sql) => sql !== undefined)

        expect(severities).toEqual([...severities].sort((a, b) => ['high', 'medium', 'low', 'info'].indexOf(a)
            - ['high', 'medium', 'low', 'info'].indexOf(b)))
        expect(new Set(statements).size).toBe(statements.length)
        expect(findings.map((finding) => finding.rule)).toEqual(expect.arrayContaining([
            'full-table-scan',
            'large-offset',
            'select-star',
        ]))
    })
})

describe('examined rows of a MariaDB ANALYZE', () => {
    it('counts the rows read under a filesort and multiplies them by the loops', () => {
        expect(examinedRowsOf({
            query_block: {
                nested_loop: [
                    {
                        read_sorted_file: {
                            r_rows: 0,
                            filesort: {
                                table: {
                                    table_name: 'orders',
                                    r_loops: 1,
                                    r_rows: 20100,
                                },
                            },
                        },
                    },
                    {
                        table: {
                            table_name: 'customers',
                            r_loops: 20100,
                            r_rows: 1,
                        },
                    },
                ],
            },
        })).toBe(40200)
    })
})
