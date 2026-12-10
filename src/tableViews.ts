import { InvalidRequestError } from './drivers/errors.js'
import type { Filter, FilterOperator } from './drivers/types.js'

export type TableViewFilter = Filter & {
    preset?: string
}

export type TableViewState = {
    filters: TableViewFilter[]
    sort: string | null
    direction: 'asc' | 'desc'
    hidden: string[]
}

export type TableView = {
    id: number
    name: string
    owner: string
    shared: boolean
    state: TableViewState
    createdAt: string
    updatedAt: string
}

const operators = new Set<FilterOperator>([
    'eq',
    'neq',
    'contains',
    'startsWith',
    'gt',
    'gte',
    'lt',
    'lte',
    'null',
    'notNull',
    'in',
    'notIn',
    'between',
])

const isText = (value: unknown): value is string => typeof value === 'string'

const columnName = (value: unknown): string => {
    if (! isText(value) || value === '' || value.length > 256) {
        throw new InvalidRequestError('A view names an invalid column')
    }

    return value
}

const filterOf = (value: unknown): TableViewFilter => {
    const raw = value as Partial<TableViewFilter> | null

    if (typeof raw !== 'object' || raw === null || ! operators.has(raw.operator as FilterOperator)) {
        throw new InvalidRequestError('A view has an invalid filter')
    }

    const filter: TableViewFilter = {
        column: columnName(raw.column),
        operator: raw.operator as FilterOperator,
    }

    if (isText(raw.value) || (Array.isArray(raw.value) && raw.value.every(isText))) {
        filter.value = raw.value
    } else if (raw.value !== undefined) {
        throw new InvalidRequestError(`The filter on ${filter.column} has an invalid value`)
    }

    if (isText(raw.preset) && /^[\w-]{1,40}$/.test(raw.preset)) {
        filter.preset = raw.preset
    }

    return filter
}

export const viewState = (value: unknown): TableViewState => {
    const raw = value as Partial<Record<keyof TableViewState, unknown>> | null

    if (typeof raw !== 'object' || raw === null) {
        throw new InvalidRequestError('Send the state of the view')
    }

    const filters = raw.filters ?? []
    const hidden = raw.hidden ?? []

    if (! Array.isArray(filters) || filters.length > 100 || ! Array.isArray(hidden) || hidden.length > 1000) {
        throw new InvalidRequestError('A view has invalid filters or hidden columns')
    }

    return {
        filters: filters.map(filterOf),
        sort: raw.sort === null || raw.sort === undefined ? null : columnName(raw.sort),
        direction: raw.direction === 'desc' ? 'desc' : 'asc',
        hidden: [...new Set(hidden.map(columnName))],
    }
}

export const viewName = (value: unknown): string => {
    const name = isText(value) ? value.trim().replace(/\s+/g, ' ') : ''

    if (name === '' || name.length > 80) {
        throw new InvalidRequestError('Give the view a name of up to 80 characters')
    }

    return name
}
