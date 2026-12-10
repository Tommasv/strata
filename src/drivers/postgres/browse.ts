import { InvalidRequestError } from '../errors.js'
import { countsFrom, knownColumn, listValue, rangeFrom, rangeValue, valueCountLimit } from '../filterValues.js'
import type {
    Filter,
    Reference,
    Row,
    RowsPage,
    RowsRequest,
    TableStructure,
    TableSummary,
    ValueCounts,
    ValueRange,
} from '../types.js'
import { dataTypes, normalizeRow, readOnly, select, type PgClient } from './client.js'
import { resolveTable } from './introspect.js'
import { defaultSchema, formatSql, Placeholders, qualify, quote, type TableName } from './sql.js'

export const tableNameOf = (table: TableSummary): TableName => {
    const schema = table.schema ?? defaultSchema

    return {
        schema,
        table: schema === defaultSchema ? table.name : table.name.slice(schema.length + 1),
    }
}

const likeEscape = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const singleValue = (filter: Filter): string => {
    if (typeof filter.value !== 'string') {
        throw new InvalidRequestError(`Filter on ${filter.column} needs a single value`)
    }

    return filter.value
}

export const buildWhere = (filters: Filter[], columns: Set<string>, placeholders: Placeholders): string => {
    const parts: string[] = []

    for (const filter of filters) {
        if (! columns.has(filter.column)) {
            throw new InvalidRequestError(`Unknown column ${filter.column}`)
        }

        const column = quote(filter.column)
        const comparisons: Partial<Record<Filter['operator'], string>> = {
            eq: '=',
            neq: '<>',
            gt: '>',
            gte: '>=',
            lt: '<',
            lte: '<=',
        }
        const comparison = comparisons[filter.operator]

        if (comparison !== undefined) {
            parts.push(`${column} ${comparison} ${placeholders.add(singleValue(filter))}`)
            continue
        }

        switch (filter.operator) {
            case 'contains':
                parts.push(`${column}::text ILIKE ${placeholders.add(`%${likeEscape(singleValue(filter))}%`)}`)
                break
            case 'startsWith':
                parts.push(`${column}::text ILIKE ${placeholders.add(`${likeEscape(singleValue(filter))}%`)}`)
                break
            case 'null':
                parts.push(`${column} IS NULL`)
                break
            case 'notNull':
                parts.push(`${column} IS NOT NULL`)
                break
            case 'in':
                parts.push(`${column} = ANY(${placeholders.add(listValue(filter))})`)
                break
            case 'notIn':
                parts.push(`${column} <> ALL(${placeholders.add(listValue(filter))})`)
                break
            case 'between': {
                const [from, to] = rangeValue(filter)
                parts.push(`${column} BETWEEN ${placeholders.add(from)} AND ${placeholders.add(to)}`)
                break
            }

            default:
                throw new InvalidRequestError(`Unknown operator ${String(filter.operator)}`)
        }
    }

    return parts.join(' AND ')
}

export const readRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    request: RowsRequest,
    timeoutSeconds: number,
): Promise<RowsPage> => {
    const columnNames = structure.columns.map((column) => column.name)
    const columns = new Set(columnNames)

    if (request.sort !== null && ! columns.has(request.sort)) {
        throw new InvalidRequestError(`Unknown column ${request.sort}`)
    }

    const primaryKey = structure.primaryKey
    const keyset = primaryKey.length > 0 && (request.sort === null || (primaryKey.length === 1
        && request.sort === primaryKey[0]))
    const placeholders = new Placeholders()
    const where = buildWhere(request.filters, columns, placeholders)
    const conditions = where === '' ? [] : [where]
    const direction = request.direction.toUpperCase()
    let orderBy: string[]

    if (keyset) {
        orderBy = primaryKey.map((key) => `${quote(key)} ${direction}`)

        if (request.after !== null) {
            if (request.after.length !== primaryKey.length) {
                throw new InvalidRequestError('Cursor does not match the primary key')
            }

            const after = request.after
            conditions.push(`(${primaryKey.map(quote).join(', ')}) ${request.direction === 'asc' ? '>' : '<'} `
                + `(${after.map((value) => placeholders.add(value)).join(', ')})`)
        }
    } else {
        orderBy = request.sort === null ? [] : [`${quote(request.sort)} ${direction}`]
        orderBy.push(...primaryKey.map(quote))
    }

    const limit = Math.min(Math.max(request.limit, 1), 1000)
    const sql = [
        `SELECT * FROM ${qualify(tableNameOf(structure.table))}`,
        conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`,
        orderBy.length === 0 ? '' : `ORDER BY ${orderBy.join(', ')}`,
        `LIMIT ${limit + 1}`,
        keyset ? '' : `OFFSET ${Math.max(request.offset, 0)}`,
    ].filter((part) => part !== '').join(' ')
    const raw = await readOnly(client, database, timeoutSeconds,
        (connection) => select(connection, sql, placeholders.values, dataTypes))
    const hasMore = raw.length > limit
    const page = raw.slice(0, limit)
    const last = page.at(-1)

    return {
        columns: columnNames,
        rows: page.map(normalizeRow),
        primaryKey,
        hasMore,
        nextCursor: keyset && hasMore && last !== undefined ? primaryKey.map((key) => last[key]) : null,
        estimatedRows: structure.table.estimatedRows,
        sql: formatSql(sql, placeholders.values),
    }
}

export const countRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<number> => {
    const placeholders = new Placeholders()
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)), placeholders)
    const sql = `SELECT count(*) AS total FROM ${qualify(tableNameOf(structure.table))}`
        + (where === '' ? '' : ` WHERE ${where}`)
    const rows = await readOnly(client, database, timeoutSeconds, (connection) => select<{
        total: string
    }>(connection, sql, placeholders.values))

    return Number(rows[0].total)
}

export const valueCounts = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<ValueCounts> => {
    const placeholders = new Placeholders()
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quote(knownColumn(column, columns))
    const where = buildWhere(filters, columns, placeholders)
    const sql = `SELECT ${name} AS value, count(*) AS total FROM ${qualify(tableNameOf(structure.table))}`
        + (where === '' ? '' : ` WHERE ${where}`)
        + ` GROUP BY ${name} ORDER BY total DESC, ${name} LIMIT ${valueCountLimit + 1}`
    const rows = await readOnly(client, database, timeoutSeconds, (connection) => select<Record<string, unknown>>(
        connection,
        sql,
        placeholders.values,
    ))

    return countsFrom(rows.map(normalizeRow))
}

export const valueRange = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<ValueRange> => {
    const placeholders = new Placeholders()
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quote(knownColumn(column, columns))
    const where = buildWhere(filters, columns, placeholders)
    const sql = `SELECT min(${name}) AS min, max(${name}) AS max FROM ${qualify(tableNameOf(structure.table))}`
        + (where === '' ? '' : ` WHERE ${where}`)
    const rows = await readOnly(client, database, timeoutSeconds, (connection) => select<Record<string, unknown>>(
        connection,
        sql,
        placeholders.values,
    ))

    return rangeFrom(rows.map(normalizeRow)[0])
}

export const referencingRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    row: Row,
    timeoutSeconds: number,
): Promise<Reference[]> => {
    const result: Reference[] = []
    const cap = 1000

    for (const key of structure.referencedBy) {
        const values = key.referencedColumns.map((column) => row[column])

        if (values.some((value) => value === null || value === undefined)) {
            continue
        }

        const placeholders = new Placeholders()
        const conditions = key.columns.map((column, index) => `${quote(column)} = ${placeholders.add(values[index])}`)
        const table = await resolveTable(client, database, key.table)
        const sql = `SELECT count(*) AS total FROM (SELECT 1 FROM ${qualify(table)}`
            + ` WHERE ${conditions.join(' AND ')} LIMIT ${cap + 1}) AS limited`
        const rows = await readOnly(client, database, timeoutSeconds, (connection) => select<{
            total: string
        }>(connection, sql, placeholders.values))
        const count = Number(rows[0].total)

        result.push({
            table: key.table,
            columns: key.columns,
            count: Math.min(count, cap),
            limited: count > cap,
            inferred: key.inferred,
        })
    }

    return result
}
