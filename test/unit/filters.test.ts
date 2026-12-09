import { describe, expect, it } from 'vitest'
import type { FieldColumn } from '../../ui/src/fieldKind.js'
import {
    conditionSql,
    dateRangeFilter,
    describeFilter,
    filterKindOf,
    filterText,
    parseFilterText,
    presetRange,
    resolvePresets,
    whereSql,
} from '../../ui/src/filters.js'

const column = (dataType: string, columnType = dataType, options?: string[]): FieldColumn => ({
    name: 'c',
    dataType,
    columnType,
    options,
})

describe('filter kinds', () => {
    it('picks the control from the column type', () => {
        expect(filterKindOf(column('int'), false)).toBe('number')
        expect(filterKindOf(column('integer'), false)).toBe('number')
        expect(filterKindOf(column('int'), true)).toBe('foreignKey')
        expect(filterKindOf(column('varchar', 'varchar(20)'), false)).toBe('text')
        expect(filterKindOf(column('enum', "enum('a','b')", ['a', 'b']), false)).toBe('enum')
        expect(filterKindOf(column('tinyint', 'tinyint(1)'), false)).toBe('boolean')
        expect(filterKindOf(column('boolean'), false)).toBe('boolean')
        expect(filterKindOf(column('datetime'), false)).toBe('date')
        expect(filterKindOf(column('timestamp without time zone'), false)).toBe('date')
        expect(filterKindOf(column('time'), false)).toBe('text')
        expect(filterKindOf(column('blob'), false)).toBe('other')
    })
})

describe('filter row text', () => {
    it('reads operators, ranges and NULL', () => {
        expect(parseFilterText('total', '>= 100', 'number')).toEqual({
            column: 'total',
            operator: 'gte',
            value: '100',
        })
        expect(parseFilterText('total', '10..50', 'number')).toEqual({
            column: 'total',
            operator: 'between',
            value: ['10', '50'],
        })
        expect(parseFilterText('total', '42', 'number')).toEqual({
            column: 'total',
            operator: 'eq',
            value: '42',
        })
        expect(parseFilterText('name', 'jan', 'text')).toEqual({
            column: 'name',
            operator: 'contains',
            value: 'jan',
        })
        expect(parseFilterText('name', 'a..b', 'text')?.operator).toBe('contains')
        expect(parseFilterText('name', '!=x', 'text')?.operator).toBe('neq')
        expect(parseFilterText('name', '^Jo', 'text')?.operator).toBe('startsWith')
        expect(parseFilterText('note', 'NULL', 'text')?.operator).toBe('null')
        expect(parseFilterText('note', '!null', 'text')?.operator).toBe('notNull')
        expect(parseFilterText('note', '  ', 'text')).toBeNull()
    })

    it('writes a filter back as the text that reads the same way', () => {
        for (const [text, kind] of [['>=100', 'number'], ['10..50', 'number'], ['jan', 'text'], ['=jan', 'text'],
            ['!=x', 'text'], ['^Jo', 'text'], ['null', 'text'], ['!null', 'text']] as const) {
            const filter = parseFilterText('c', text, kind)

            expect(filter).not.toBeNull()
            expect(parseFilterText('c', filterText(filter as NonNullable<typeof filter>), kind)).toEqual(filter)
        }
    })
})

describe('chips', () => {
    it('shows lists, ranges, presets and labels', () => {
        expect(describeFilter({
            column: 'status',
            operator: 'in',
            value: ['paid', 'shipped'],
        })).toEqual({
            operator: 'is',
            value: 'paid, shipped',
        })
        expect(describeFilter({
            column: 'customer_id',
            operator: 'in',
            value: ['1', '2', '3', '4'],
        }, {
            1: 'Ada',
            2: 'Bo',
        }).value).toBe('Ada, Bo +2')
        expect(describeFilter(dateRangeFilter('created_at', '2026-01-01', '2026-01-31', true))).toEqual({
            operator: 'between',
            value: '2026-01-01 – 2026-01-31',
        })
        expect(describeFilter(dateRangeFilter('created_at', '2026-01-01', '2026-01-31', true, 'lastMonth'))).toEqual({
            operator: 'within',
            value: 'Last month',
        })
        expect(describeFilter({
            column: 'note',
            operator: 'null',
        })).toEqual({
            operator: 'is NULL',
            value: '',
        })
    })
})

describe('date presets', () => {
    it('computes ranges from the local date', () => {
        const now = new Date(2026, 2, 3, 15, 0)

        expect(presetRange('today', now)).toEqual(['2026-03-03', '2026-03-03'])
        expect(presetRange('last7', now)).toEqual(['2026-02-25', '2026-03-03'])
        expect(presetRange('thisMonth', now)).toEqual(['2026-03-01', '2026-03-31'])
        expect(presetRange('lastMonth', now)).toEqual(['2026-02-01', '2026-02-28'])
        expect(presetRange('lastYear', now)).toEqual(['2025-01-01', '2025-12-31'])
        expect(presetRange('unknown', now)).toBeNull()
    })

    it('moves a saved preset to the current date and keeps the time bound', () => {
        const saved = dateRangeFilter('created_at', '2020-01-01', '2020-01-07', true, 'last7')
        const plain = dateRangeFilter('created_at', '2020-01-01', '2020-01-07', true)

        expect(resolvePresets([saved, plain], new Date(2026, 2, 3))).toEqual([
            {
                ...saved,
                value: ['2026-02-25', '2026-03-03 23:59:59.999999'],
            },
            plain,
        ])
    })
})

describe('SQL of the filters', () => {
    it('quotes names and values for each engine', () => {
        const filters = [
            {
                column: 'status',
                operator: 'in',
                value: ['paid', "o'k"],
            },
            {
                column: 'name',
                operator: 'contains',
                value: '50%',
            },
        ]

        expect(whereSql(filters, 'mariadb')).toBe("`status` IN ('paid', 'o''k')\n  AND `name` LIKE '%50\\%%'")
        expect(whereSql(filters, 'postgres'))
            .toBe("\"status\" IN ('paid', 'o''k')\n  AND \"name\"::text ILIKE '%50\\%%'")
        expect(conditionSql(filters[1], 'sqlite')).toBe("CAST(\"name\" AS TEXT) LIKE '%50\\%%' ESCAPE '\\'")
        expect(conditionSql({
            column: 'id',
            operator: 'notIn',
            value: ['1'],
        }, 'mariadb')).toBe("`id` <> '1'")
        expect(conditionSql({
            column: 'total',
            operator: 'gte',
            value: '10',
        }, 'postgres')).toBe("\"total\" >= '10'")
    })
})
