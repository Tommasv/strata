import { dateKindOf } from './dateInput.js'
import { fieldKindOf, type FieldColumn } from './fieldKind.js'

export type Filter = {
    column: string
    operator: string
    value?: string | string[]
    preset?: string
}

type EngineKind = 'mariadb' | 'postgres' | 'sqlite'

export type FilterKind = 'number' | 'text' | 'enum' | 'boolean' | 'date' | 'foreignKey' | 'other'

export type DatePreset = {
    id: string
    label: string
}

const numberTypes = new Set([
    'tinyint',
    'smallint',
    'mediumint',
    'int',
    'integer',
    'bigint',
    'decimal',
    'numeric',
    'float',
    'double',
    'real',
    'double precision',
    'smallserial',
    'serial',
    'bigserial',
    'money',
])

export const operatorLabels: Record<string, string> = {
    eq: '=',
    neq: '≠',
    contains: 'contains',
    startsWith: 'starts with',
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
    in: 'is',
    notIn: 'is not',
    between: 'between',
    null: 'is NULL',
    notNull: 'is not NULL',
}

export const datePresets: DatePreset[] = [
    {
        id: 'today',
        label: 'Today',
    },
    {
        id: 'yesterday',
        label: 'Yesterday',
    },
    {
        id: 'last7',
        label: 'Last 7 days',
    },
    {
        id: 'last30',
        label: 'Last 30 days',
    },
    {
        id: 'thisMonth',
        label: 'This month',
    },
    {
        id: 'lastMonth',
        label: 'Last month',
    },
    {
        id: 'thisYear',
        label: 'This year',
    },
    {
        id: 'lastYear',
        label: 'Last year',
    },
]

export const filterKindOf = (column: FieldColumn, foreignKey: boolean): FilterKind => {
    if (foreignKey) {
        return 'foreignKey'
    }

    const kind = fieldKindOf(column)

    if (kind === 'enum' || kind === 'boolean') {
        return kind
    }

    if (kind === 'binary') {
        return 'other'
    }

    if (kind === 'date') {
        return dateKindOf(column.dataType) === 'time' ? 'text' : 'date'
    }

    return numberTypes.has(column.dataType.toLowerCase()) ? 'number' : 'text'
}

const pad = (value: number): string => String(value).padStart(2, '0')

export const localDate = (date: Date): string =>
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

const shifted = (now: Date, days: number): string => localDate(new Date(now.getFullYear(), now.getMonth(),
    now.getDate() - days))

export const presetRange = (id: string, now: Date): [string, string] | null => {
    const year = now.getFullYear()
    const month = now.getMonth()
    const ranges: Record<string, [string, string]> = {
        today: [shifted(now, 0), shifted(now, 0)],
        yesterday: [shifted(now, 1), shifted(now, 1)],
        last7: [shifted(now, 6), shifted(now, 0)],
        last30: [shifted(now, 29), shifted(now, 0)],
        thisMonth: [localDate(new Date(year, month, 1)), localDate(new Date(year, month + 1, 0))],
        lastMonth: [localDate(new Date(year, month - 1, 1)), localDate(new Date(year, month, 0))],
        thisYear: [`${year}-01-01`, `${year}-12-31`],
        lastYear: [`${year - 1}-01-01`, `${year - 1}-12-31`],
    }

    return ranges[id] ?? null
}

export const endOfDay = (date: string): string => /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date} 23:59:59.999999` : date

export const dateRangeFilter = (column: string, from: string, to: string, withTime: boolean,
    preset?: string): Filter => ({
    column,
    operator: 'between',
    value: [from, withTime ? endOfDay(to) : to],
    ...preset === undefined
        ? {}
        : {
            preset,
        },
})

export const resolvePresets = (filters: Filter[], now: Date): Filter[] => filters.map((filter) => {
    const range = filter.preset === undefined ? null : presetRange(filter.preset, now)

    if (range === null || ! Array.isArray(filter.value)) {
        return filter
    }

    return {
        ...filter,
        value: [range[0], filter.value[1].length > 10 ? endOfDay(range[1]) : range[1]],
    }
})

const valueList = (filter: Filter): string[] => {
    if (Array.isArray(filter.value)) {
        return filter.value
    }

    return (filter.value ?? '').split(',').map((item) => item.trim())
}

const shortDate = (value: string): string => value.replace(/ 23:59:59\.999999$/, '')

export const describeFilter = (filter: Filter, labels: Record<string, string> = {}): {
    operator: string
    value: string
} => {
    const preset = datePresets.find((item) => item.id === filter.preset)

    if (preset !== undefined) {
        return {
            operator: 'within',
            value: preset.label,
        }
    }

    if (filter.operator === 'in' || filter.operator === 'notIn') {
        const names = valueList(filter).map((value) => labels[value] ?? value)

        return {
            operator: operatorLabels[filter.operator],
            value: names.length > 3 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', '),
        }
    }

    if (filter.operator === 'between') {
        const [from, to] = valueList(filter)

        return {
            operator: operatorLabels.between,
            value: `${shortDate(from ?? '')} – ${shortDate(to ?? '')}`,
        }
    }

    return {
        operator: operatorLabels[filter.operator] ?? filter.operator,
        value: filter.operator === 'null' || filter.operator === 'notNull' ? '' : String(filter.value ?? ''),
    }
}

const textOperators: Record<string, string> = {
    '>=': 'gte',
    '<=': 'lte',
    '!=': 'neq',
    '<>': 'neq',
    '>': 'gt',
    '<': 'lt',
    '=': 'eq',
    '^': 'startsWith',
}

export const parseFilterText = (column: string, text: string, kind: FilterKind): Filter | null => {
    const trimmed = text.trim()

    if (trimmed === '') {
        return null
    }

    if (/^(null|empty)$/i.test(trimmed)) {
        return {
            column,
            operator: 'null',
        }
    }

    if (/^(!null|not null|!empty)$/i.test(trimmed)) {
        return {
            column,
            operator: 'notNull',
        }
    }

    const range = /^(.+?)\.\.(.+)$/.exec(trimmed)

    if (range !== null && kind !== 'text') {
        return {
            column,
            operator: 'between',
            value: [range[1].trim(), range[2].trim()],
        }
    }

    const operator = /^(>=|<=|!=|<>|>|<|=|\^)\s*(.+)$/.exec(trimmed)

    if (operator !== null) {
        return {
            column,
            operator: textOperators[operator[1]],
            value: operator[2],
        }
    }

    return {
        column,
        operator: kind === 'text' ? 'contains' : 'eq',
        value: trimmed,
    }
}

export const filterText = (filter: Filter): string => {
    if (filter.operator === 'null') {
        return 'null'
    }

    if (filter.operator === 'notNull') {
        return '!null'
    }

    if (filter.operator === 'between') {
        return valueList(filter).join('..')
    }

    const value = String(filter.value ?? '')
    const prefixes: Record<string, string> = {
        neq: '!=',
        gt: '>',
        gte: '>=',
        lt: '<',
        lte: '<=',
        startsWith: '^',
    }

    if (filter.operator === 'contains' || filter.operator === 'in') {
        return value
    }

    if (filter.operator === 'eq') {
        return `=${value}`
    }

    return `${prefixes[filter.operator] ?? ''}${value}`
}

export const quoteName = (name: string, engine: EngineKind): string => engine === 'mariadb'
    ? `\`${name.replace(/`/g, '``')}\``
    : `"${name.replace(/"/g, '""')}"`

const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`

const likeEscape = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const likeSql = (name: string, pattern: string, engine: EngineKind): string => {
    if (engine === 'postgres') {
        return `${name}::text ILIKE ${literal(pattern)}`
    }

    return engine === 'sqlite'
        ? `CAST(${name} AS TEXT) LIKE ${literal(pattern)} ESCAPE '\\'`
        : `${name} LIKE ${literal(pattern)}`
}

export const conditionSql = (filter: Filter, engine: EngineKind): string => {
    const name = quoteName(filter.column, engine)
    const single = String(filter.value ?? '')
    const list = valueList(filter).map(literal)
    const comparisons: Record<string, string> = {
        eq: '=',
        neq: '<>',
        gt: '>',
        gte: '>=',
        lt: '<',
        lte: '<=',
    }

    switch (filter.operator) {
        case 'contains':
            return likeSql(name, `%${likeEscape(single)}%`, engine)
        case 'startsWith':
            return likeSql(name, `${likeEscape(single)}%`, engine)
        case 'in':
            return list.length === 1 ? `${name} = ${list[0]}` : `${name} IN (${list.join(', ')})`
        case 'notIn':
            return list.length === 1 ? `${name} <> ${list[0]}` : `${name} NOT IN (${list.join(', ')})`
        case 'between':
            return `${name} BETWEEN ${list[0]} AND ${list[1]}`
        case 'null':
            return `${name} IS NULL`
        case 'notNull':
            return `${name} IS NOT NULL`
    }

    return `${name} ${comparisons[filter.operator] ?? '='} ${literal(single)}`
}

export const whereSql = (filters: Filter[], engine: EngineKind): string => filters
    .map((filter) => conditionSql(filter, engine))
    .join('\n  AND ')

export const cellFilterValue = (value: string | number | boolean | object | null): string | null => {
    if (value === null || typeof value === 'object') {
        return null
    }

    if (typeof value === 'boolean') {
        return value ? 'true' : 'false'
    }

    return String(value)
}
