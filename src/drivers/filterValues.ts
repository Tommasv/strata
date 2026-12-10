import { InvalidRequestError } from './errors.js'
import type { Filter, Row, ValueCounts, ValueRange } from './types.js'

export const listValue = (filter: Filter): string[] => {
    if (filter.value === undefined || filter.value.length === 0) {
        throw new InvalidRequestError(`Filter on ${filter.column} needs at least one value`)
    }

    const list = Array.isArray(filter.value) ? filter.value : filter.value.split(',')

    return list.map((item) => String(item).trim())
}

export const valueCountLimit = 50

export const knownColumn = (column: string, columns: Set<string>): string => {
    if (! columns.has(column)) {
        throw new InvalidRequestError(`Unknown column ${column}`)
    }

    return column
}

export const countsFrom = (rows: Row[]): ValueCounts => ({
    values: rows.slice(0, valueCountLimit).map((row) => ({
        value: row.value,
        count: Number(row.total),
    })),
    more: rows.length > valueCountLimit,
})

export const rangeFrom = (row: Row | undefined): ValueRange => ({
    min: row?.min ?? null,
    max: row?.max ?? null,
})

export const rangeValue = (filter: Filter): [string, string] => {
    if (! Array.isArray(filter.value) || filter.value.length !== 2
        || filter.value.some((item) => typeof item !== 'string')) {
        throw new InvalidRequestError(`Filter on ${filter.column} needs a from and a to value`)
    }

    return [filter.value[0], filter.value[1]]
}
