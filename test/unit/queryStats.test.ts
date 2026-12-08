import { describe, expect, it } from 'vitest'
import type { Index } from '../../src/drivers/types.js'
import { compareGroups, compareWindows, windowOf, type CollectedGroup } from '../../src/http/queryStatsRoutes.js'
import { bucketOf, explainable, fillPlaceholders, hashOf, splitBucket } from '../../src/queryStats/collector.js'
import { findRedundant, findUnused } from '../../src/queryStats/indexHealth.js'
import { createStore } from '../../src/store.js'

const index = (name: string, columns: string[], options: Partial<Index> = {}): Index => ({
    name,
    primary: name === 'PRIMARY',
    unique: name === 'PRIMARY',
    type: 'BTREE',
    columns,
    subParts: columns.map(() => null),
    cardinality: null,
    ...options,
})

const group = (hash: string, averageMs: number, calls = 10): CollectedGroup => ({
    hash,
    pattern: `SELECT ${hash}`,
    sample: `SELECT ${hash}`,
    database: 'shop',
    count: calls,
    totalMs: averageMs * calls,
    averageMs,
    maxMs: averageMs,
    rowsExamined: null,
    rowsSent: null,
    firstSeen: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-01T00:00:00.000Z',
    keys: null,
})

describe('collecting queries', () => {
    it('puts queries into five-minute buckets', () => {
        expect(bucketOf(new Date('2026-03-04T10:17:59.900Z'))).toBe('2026-03-04T10:15:00.000Z')
        expect(bucketOf(new Date('2026-03-04T10:20:00.000Z'))).toBe('2026-03-04T10:20:00.000Z')
    })

    it('explains only reading statements', () => {
        expect(explainable('SELECT * FROM orders WHERE id = 1')).toBe(true)
        expect(explainable('  (SELECT 1) UNION (SELECT 2)')).toBe(true)
        expect(explainable('WITH a AS (SELECT 1) SELECT * FROM a')).toBe(true)
        expect(explainable('UPDATE orders SET status = 1')).toBe(false)
        expect(explainable('SELECT * FROM orders FOR UPDATE')).toBe(false)
        expect(explainable('SELECT 1 INTO OUTFILE \'/tmp/x\'')).toBe(false)
    })

    it('turns digest placeholders into values a server accepts', () => {
        expect(fillPlaceholders('SELECT * FROM `orders` WHERE `status` = ? LIMIT ?'))
            .toBe('SELECT * FROM `orders` WHERE `status` = \'1\' LIMIT 10')
        expect(fillPlaceholders('SELECT * FROM t WHERE a IN (?, ?) LIMIT ?, ?'))
            .toBe('SELECT * FROM t WHERE a IN (\'1\', \'1\') LIMIT 10, 10')
    })

    it('stores totals by bucket and keeps the slowest sample', () => {
        const { queryStats } = createStore(':memory:')
        const delta = {
            database: 'shop',
            hash: hashOf('SELECT ?'),
            pattern: 'SELECT ?',
            bucket: '2026-01-01T10:00:00.000Z',
            rowsExamined: 10,
            rowsSent: 1,
            seenAt: '2026-01-01T10:01:00.000Z',
        }
        queryStats.addDeltas('it', [{
            ...delta,
            sample: 'SELECT 1',
            calls: 2,
            totalMs: 20,
            maxMs: 15,
        }])
        queryStats.addDeltas('it', [{
            ...delta,
            sample: 'SELECT 2',
            calls: 1,
            totalMs: 40,
            maxMs: 40,
        }, {
            ...delta,
            sample: 'SELECT 3',
            bucket: '2026-01-01T10:05:00.000Z',
            calls: 1,
            totalMs: 5,
            maxMs: 5,
            rowsExamined: null,
        }])
        const [found] = queryStats.groups('it', 'shop', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')

        expect(found).toMatchObject({
            sample: 'SELECT 2',
            calls: 4,
            totalMs: 65,
            maxMs: 40,
            rowsExamined: 20,
            firstSeen: '2026-01-01T10:00:00.000Z',
            lastSeen: '2026-01-01T10:05:00.000Z',
            keys: null,
        })
        expect(queryStats.groups('it', 'shop', '2026-01-01T10:05:00.000Z', '2026-01-02T00:00:00.000Z')[0].calls)
            .toBe(1)
        expect(queryStats.unexplained('it', 'shop', 10)).toHaveLength(1)

        queryStats.setKeys('it', 'shop', found.hash, ['idx_status'])

        expect(queryStats.unexplained('it', 'shop', 10)).toHaveLength(0)
        expect(queryStats.unexplained('it', 'shop', 10, '9999')).toHaveLength(0)

        queryStats.addDeltas('it', [{
            ...delta,
            sample: 'SELECT 4',
            calls: 1,
            totalMs: 1,
            maxMs: 1,
            seenAt: '9000-01-01T00:00:00.000Z',
        }])

        expect(queryStats.unexplained('it', 'shop', 10, '9999')).toHaveLength(1)
        expect(queryStats.unexplained('it', 'shop', 10, '2000')).toHaveLength(0)
        expect(queryStats.patternKeys('it', 'shop', '2026-01-01T00:00:00.000Z')).toEqual([{
            pattern: 'SELECT ?',
            keys: ['idx_status'],
        }])

        queryStats.prune('2026-01-01T10:05:00.000Z')

        expect(queryStats.groups('it', 'shop', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')[0].calls)
            .toBe(1)

        queryStats.prune('2026-01-02T00:00:00.000Z')

        expect(queryStats.range('it', 'shop')).toEqual({
            first: null,
            last: null,
        })
        expect(queryStats.unexplained('it', 'shop', 10)).toHaveLength(0)
    })

    it('keeps collection off until it is turned on, per database', () => {
        const { queryStats } = createStore(':memory:')

        expect(queryStats.collected()).toEqual([])

        queryStats.enable('it', 'shop', 10)
        queryStats.enable('it', 'shop', 0)
        queryStats.enable('it', 'blog', 5)

        expect(queryStats.collected('it').map((item) => [item.database, item.thresholdMs])).toEqual([
            ['blog', 5],
            ['shop', 0],
        ])

        queryStats.disable('it', 'shop')

        expect(queryStats.collected('it').map((item) => item.database)).toEqual(['blog'])
    })
})

describe('time windows and comparison', () => {
    const now = new Date('2026-05-01T12:00:00.000Z')

    it('defaults to the last day and refuses wrong windows', () => {
        expect(windowOf(undefined, undefined, now)).toEqual({
            from: '2026-04-30T12:00:00.000Z',
            to: '2026-05-01T12:01:00.000Z',
        })
        expect(() => windowOf('2026-05-01T12:00:00Z', '2026-05-01T11:00:00Z', now)).toThrow(/ends before/)
        expect(() => windowOf('2026-01-01T00:00:00Z', '2026-05-01T00:00:00Z', now)).toThrow(/at most/)
        expect(() => windowOf('yesterday', undefined, now)).toThrow(/date and time/)
    })

    it('compares equally long windows split at the change', () => {
        expect(compareWindows('2026-05-01T10:02:00.000Z', now)).toEqual({
            before: {
                from: '2026-05-01T08:00:00.000Z',
                to: '2026-05-01T10:02:00.000Z',
            },
            after: {
                from: '2026-05-01T10:02:00.000Z',
                to: '2026-05-01T12:00:00.001Z',
            },
        })
        expect(compareWindows('2026-05-01T11:59:00.000Z', now).before.from).toBe('2026-05-01T11:50:00.000Z')
        expect(compareWindows('2026-03-01T10:00:00.000Z', now).after.to).toBe('2026-03-15T10:00:00.000Z')
    })

    it('starts a new bucket at a change inside five minutes', () => {
        const markers = [{
            at: '2026-05-01T10:02:00.000Z',
        }, {
            at: '2026-05-01T10:03:30.000Z',
        }]

        expect(splitBucket(new Date('2026-05-01T10:01:59.000Z'), markers)).toBe('2026-05-01T10:00:00.000Z')
        expect(splitBucket(new Date('2026-05-01T10:02:10.000Z'), markers)).toBe('2026-05-01T10:02:00.000Z')
        expect(splitBucket(new Date('2026-05-01T10:04:00.000Z'), markers)).toBe('2026-05-01T10:03:30.000Z')
        expect(splitBucket(new Date('2026-05-01T10:06:00.000Z'), markers)).toBe('2026-05-01T10:05:00.000Z')
    })

    it('compares the average time of each query before and after a change', () => {
        const result = compareGroups([group('a', 100), group('b', 10)], [group('a', 20), group('c', 5)])

        expect(result.map((item) => [item.hash, item.change])).toEqual([
            ['a', -80],
            ['b', null],
            ['c', null],
        ])
        expect(result[1].after).toBeNull()
        expect(result[2].before).toBeNull()
    })
})

describe('index health', () => {
    it('finds duplicate and prefix indexes, but keeps unique ones', () => {
        const tables = new Map([['orders', [
            index('PRIMARY', ['id']),
            index('idx_customer', ['customer_id']),
            index('idx_customer_created', ['customer_id', 'created']),
            index('idx_status', ['status']),
            index('idx_status_again', ['status']),
            index('uniq_reference', ['reference'], {
                unique: true,
            }),
            index('idx_reference', ['reference']),
            index('idx_note', ['note'], {
                subParts: [10],
            }),
            index('idx_note_full', ['note']),
            index('ft_note', ['note'], {
                type: 'FULLTEXT',
            }),
            index('idx_id', ['id']),
        ]]])
        const result = findRedundant(tables, new Map([['orders\u0000idx_customer', 16384]]))

        expect(result.map((item) => [item.index, item.coveredBy, item.exact])).toEqual([
            ['idx_customer', 'idx_customer_created', false],
            ['idx_status_again', 'idx_status', true],
            ['idx_reference', 'uniq_reference', true],
            ['idx_id', 'PRIMARY', true],
        ])
        expect(result[0]).toMatchObject({
            bytes: 16384,
            drop: 'ALTER TABLE `orders` DROP INDEX `idx_customer`, ALGORITHM=INSTANT;',
        })
    })

    it('lists indexes no collected query and no counter used', () => {
        const tables = new Map([['orders', [
            index('PRIMARY', ['id']),
            index('idx_status', ['status']),
            index('idx_created', ['created']),
            index('idx_customer', ['customer_id']),
            index('idx_note', ['note']),
            index('uniq_reference', ['reference'], {
                unique: true,
            }),
        ]]])
        const result = findUnused({
            tables,
            bytes: new Map([['orders\u0000idx_note', 1000], ['orders\u0000idx_customer', 5000]]),
            usedKeys: new Set(['idx_status']),
            usage: {
                indexes: new Map([['orders\u0000idx_created', {
                    reads: 12,
                    queries: [],
                    source: 'performance_schema',
                }]]),
                sources: ['performance_schema'],
            },
            foreignKeys: new Map([['orders\u0000idx_customer', 'fk_customer']]),
        })

        expect(result.map((item) => [item.index, item.reads, item.foreignKey, item.drop !== null])).toEqual([
            ['idx_customer', 0, 'fk_customer', false],
            ['idx_note', 0, null, true],
        ])
    })
})
