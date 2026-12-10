import type { Filter } from './filters.js'

export type ViewState = {
    filters: Filter[]
    sort: string | null
    direction: 'asc' | 'desc'
    hidden: string[]
}

export type SavedView = {
    id: number
    name: string
    owner: string
    shared: boolean
    mine: boolean
    editable: boolean
    state: ViewState
    createdAt: string
    updatedAt: string
}

type Query = Record<string, unknown>

const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null

const parsedList = <T>(value: unknown): T[] => {
    const raw = text(value)

    if (raw === null) {
        return []
    }

    try {
        const parsed = JSON.parse(raw) as unknown

        return Array.isArray(parsed) ? parsed as T[] : []
    } catch {
        return []
    }
}

const normal = (state: ViewState) => ({
    filters: state.filters.map((filter) => ({
        column: filter.column,
        operator: filter.operator,
        value: filter.value ?? null,
        preset: filter.preset ?? null,
    })),
    sort: state.sort,
    direction: state.sort === null ? 'asc' : state.direction,
    hidden: [...state.hidden].sort(),
})

export const sameState = (a: ViewState, b: ViewState): boolean =>
    JSON.stringify(normal(a)) === JSON.stringify(normal(b))

export const emptyState = (): ViewState => ({
    filters: [],
    sort: null,
    direction: 'asc',
    hidden: [],
})

export const stateFromQuery = (query: Query, columns: string[]): Omit<ViewState, 'hidden'> & {
    hidden: string[] | null
} => {
    const sort = text(query.sort)

    return {
        filters: parsedList<Filter>(query.filters),
        sort: sort !== null && columns.includes(sort) ? sort : null,
        direction: query.dir === 'desc' ? 'desc' : 'asc',
        hidden: text(query.hidden) === null
            ? null
            : parsedList<unknown>(query.hidden).filter((column): column is string => typeof column === 'string'
                && columns.includes(column)),
    }
}

export const viewIdFromQuery = (query: Query): number | null => {
    const id = Number(text(query.view))

    return Number.isInteger(id) && id > 0 ? id : null
}

export const stateQuery = (state: Omit<ViewState, 'hidden'>, viewId: number | null): Record<string, string> => ({
    ...viewId === null ? {} : {
        view: String(viewId),
    },
    ...state.filters.length === 0 ? {} : {
        filters: JSON.stringify(state.filters),
    },
    ...state.sort === null ? {} : {
        sort: state.sort,
        dir: state.direction,
    },
})

export const shareQuery = (state: ViewState, viewId: number | null): Record<string, string> => ({
    ...stateQuery(state, viewId),
    ...state.hidden.length === 0 ? {} : {
        hidden: JSON.stringify(state.hidden),
    },
})
