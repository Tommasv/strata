import type { EngineKind } from '../config.js'
import type { Column, Index } from '../drivers/types.js'
import { createIndexSql, maxIndexName, quoteName } from './dialect.js'
import type { QueryShape } from './shape.js'
import type { Suggestion, TableStats } from './types.js'

const prefixTypes = new Set([
    'tinytext',
    'text',
    'mediumtext',
    'longtext',
    'tinyblob',
    'blob',
    'mediumblob',
    'longblob',
])

const fixedWidths: Record<string, number> = {
    tinyint: 1,
    smallint: 2,
    mediumint: 3,
    int: 4,
    integer: 4,
    bigint: 8,
    float: 4,
    double: 8,
    date: 3,
    time: 3,
    datetime: 5,
    timestamp: 4,
    year: 1,
}

const prefixLength = 100

const rewritableFunctions = new Set(['DATE', 'YEAR'])

export const indexName = (table: string, columns: string[], engine: EngineKind = 'mariadb'): string => {
    const name = `idx_${table}_${columns.join('_')}`.replace(/[^a-zA-Z0-9_]/g, '_')

    return name.slice(0, maxIndexName(engine))
}

const columnWidth = (column: Column): number => {
    const fixed = fixedWidths[column.dataType]

    if (fixed !== undefined) {
        return fixed
    }

    if (column.dataType === 'decimal') {
        return 8
    }

    if (prefixTypes.has(column.dataType)) {
        return prefixLength
    }

    return Math.min(Math.ceil((column.octetLength ?? 32) / 4), 256)
}

export const estimateIndexBytes = (stats: TableStats, columns: string[]): number | null => {
    const primary = stats.indexes.find((index) => index.primary)?.columns ?? []
    const all = [...columns, ...primary.filter((column) => ! columns.includes(column))]
    const definitions = all.map((name) => stats.columns.find((column) => column.name === name))

    if (definitions.some((definition) => definition === undefined)) {
        return null
    }

    const rowBytes = (definitions as Column[]).reduce((sum, column) => sum + columnWidth(column), 0) + 14

    return Math.round(stats.rows * rowBytes * 1.4)
}

export const coveringIndex = (indexes: Index[], columns: string[]): Index | null => indexes.find((index) =>
    columns.every((column, position) => index.columns[position]?.toLowerCase() === column.toLowerCase())) ?? null

const cardinality = (stats: TableStats, column: string): number => {
    const index = stats.indexes.find((item) => item.columns[0] === column && item.columns.length === 1)

    return index?.cardinality ?? 0
}

export type SuggestOptions = {
    engine: EngineKind
    includeJoins: boolean
    includeSort: boolean
}

export const indexSuggestion = (stats: TableStats, columns: string[], engine: EngineKind, description: string):
    Suggestion => {
    const name = indexName(stats.name, columns, engine)
    const parts = columns.map((column) => {
        const definition = stats.columns.find((item) => item.name === column)

        return engine === 'mariadb' && definition !== undefined && prefixTypes.has(definition.dataType)
            ? `${quoteName(engine, column)}(${prefixLength})`
            : quoteName(engine, column)
    })

    return {
        table: stats.name,
        columns,
        indexName: name,
        sql: createIndexSql(engine, stats.name, name, parts),
        estimatedBytes: estimateIndexBytes(stats, columns),
        description,
    }
}

export const suggestIndex = (shape: QueryShape, stats: TableStats, options: SuggestOptions): Suggestion | null => {
    const known = new Set(stats.columns.map((column) => column.name))
    const own = (table: string | null, column: string) => table === stats.name && known.has(column)
    const usable = shape.predicates.filter((predicate) => own(predicate.table, predicate.column)
        && predicate.functionName === null && ! predicate.inOr && predicate.literal !== 'column')
    const equality = usable
        .filter((predicate) => predicate.kind === 'eq' || predicate.kind === 'null'
            || (predicate.kind === 'in' && predicate.literal !== 'other'))
        .map((predicate) => predicate.column)

    if (options.includeJoins) {
        for (const join of shape.joins) {
            if (own(join.left.table, join.left.column) && join.right.table !== stats.name) {
                equality.push(join.left.column)
            }

            if (own(join.right.table, join.right.column) && join.left.table !== stats.name) {
                equality.push(join.right.column)
            }
        }
    }

    const uniqueEquality = [...new Set(equality)].sort((a, b) => cardinality(stats, b) - cardinality(stats, a))
    const rewritten = shape.predicates.filter((predicate) => own(predicate.table, predicate.column)
        && predicate.kind === 'eq' && ! predicate.inOr && rewritableFunctions.has(predicate.functionName ?? ''))
    const ranges = [
        ...usable
            .filter((predicate) => predicate.kind === 'range'
                || (predicate.kind === 'like' && ! predicate.leadingWildcard))
            .map((predicate) => predicate.column),
        ...rewritten.map((predicate) => predicate.column),
    ].filter((column) => ! uniqueEquality.includes(column))
    const sortSource = shape.groupBy.length > 0 ? shape.groupBy : shape.orderBy
    const sortColumns = options.includeSort && sortSource.length > 0
        && sortSource.every((ref) => own(ref.table, ref.column))
        ? sortSource.map((ref) => ref.column).filter((column) => ! uniqueEquality.includes(column))
        : []
    const columns = [...uniqueEquality]

    if (ranges.length > 0) {
        columns.push(ranges[0])
    } else {
        columns.push(...sortColumns)
    }

    const selected = [...new Set(columns)].slice(0, 5)

    if (selected.length === 0 || coveringIndex(stats.indexes, selected) !== null) {
        return null
    }

    const afterRewrite = rewritten.find((predicate) => selected.includes(predicate.column)
        && ! usable.some((other) => other.column === predicate.column))

    return indexSuggestion(stats, selected, options.engine, (selected.length === 1
        ? `Index on ${selected[0]}`
        : `Composite index: equality columns first, then the range or sort column (${selected.join(', ')})`)
        + (afterRewrite === undefined
            ? ''
            : `; it is used once ${afterRewrite.functionName}(${afterRewrite.column}) is rewritten as a range`))
}
