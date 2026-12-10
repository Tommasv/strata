import { describe, expect, it } from 'vitest'
import { viewName, viewState } from '../../src/tableViews.js'
import { sameState, shareQuery, stateFromQuery, stateQuery, viewIdFromQuery } from '../../ui/src/tableViews.js'

const state = {
    filters: [
        {
            column: 'created_at',
            operator: 'between',
            value: ['2026-01-01', '2026-01-07'],
            preset: 'last7',
        },
    ],
    sort: 'total',
    direction: 'desc' as const,
    hidden: ['note'],
}

describe('saved view state on the server', () => {
    it('keeps filters with date presets, sorting and hidden columns', () => {
        expect(viewState(state)).toEqual(state)
    })

    it('drops unknown keys and duplicates', () => {
        expect(viewState({
            filters: [
                {
                    column: 'status',
                    operator: 'eq',
                    value: 'paid',
                    sql: '1 = 1',
                },
            ],
            sort: null,
            direction: 'sideways',
            hidden: ['a', 'a'],
        })).toEqual({
            filters: [
                {
                    column: 'status',
                    operator: 'eq',
                    value: 'paid',
                },
            ],
            sort: null,
            direction: 'asc',
            hidden: ['a'],
        })
    })

    it.each([
        null,
        {
            filters: [
                {
                    column: 'status',
                    operator: 'raw',
                },
            ],
        },
        {
            filters: [
                {
                    column: 'status',
                    operator: 'eq',
                    value: {
                        nested: true,
                    },
                },
            ],
        },
        {
            hidden: [''],
        },
        {
            sort: 42,
        },
    ])('refuses %j', (value) => {
        expect(() => viewState(value)).toThrow()
    })

    it('normalises names', () => {
        expect(viewName('  Paid\n  orders ')).toBe('Paid orders')
        expect(() => viewName(' ')).toThrow()
        expect(() => viewName('x'.repeat(81))).toThrow()
    })
})

describe('saved view state in the URL', () => {
    it('round-trips through the query', () => {
        const query = shareQuery(state, 7)

        expect(viewIdFromQuery(query)).toBe(7)
        expect(stateFromQuery(query, ['created_at', 'total', 'note'])).toEqual(state)
        expect(stateQuery(state, null)).not.toHaveProperty('hidden')
    })

    it('ignores columns the table does not have and broken values', () => {
        expect(stateFromQuery({
            sort: 'gone',
            hidden: '["gone","note",3]',
            filters: '{broken',
        }, ['note'])).toEqual({
            filters: [],
            sort: null,
            direction: 'asc',
            hidden: ['note'],
        })
        expect(viewIdFromQuery({
            view: 'x',
        })).toBeNull()
    })

    it('compares states regardless of hidden column order and direction without sort', () => {
        expect(sameState({
            ...state,
            hidden: ['b', 'a'],
        }, {
            ...state,
            hidden: ['a', 'b'],
        })).toBe(true)
        expect(sameState({
            ...state,
            sort: null,
            direction: 'desc',
        }, {
            ...state,
            sort: null,
            direction: 'asc',
        })).toBe(true)
        expect(sameState(state, {
            ...state,
            direction: 'asc',
        })).toBe(false)
    })
})
