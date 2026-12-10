import { InvalidRequestError } from '../errors.js'
import { countsFrom, knownColumn, listValue, rangeFrom, rangeValue, valueCountLimit } from '../filterValues.js'
import type {
    Column,
    Filter,
    Reference,
    Row,
    RowsPage,
    RowsRequest,
    SearchHit,
    TableStructure,
    ValueCounts,
    ValueRange,
} from '../types.js'
import { normalizeRow } from '../postgres/client.js'
import { all, type SqliteClient } from './client.js'
import { listColumns, listTables } from './introspect.js'
import { formatSql, quote } from './sql.js'

const likeEscape = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const singleValue = (filter: Filter): string => {
    if (typeof filter.value !== 'string') {
        throw new InvalidRequestError(`Filter on ${filter.column} needs a single value`)
    }

    return filter.value
}

const comparisons: Partial<Record<Filter['operator'], string>> = {
    eq: '=',
    neq: '<>',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
}

export const buildWhere = (filters: Filter[], columns: Set<string>, values: unknown[]): string => {
    const parts: string[] = []

    for (const filter of filters) {
        if (! columns.has(filter.column)) {
            throw new InvalidRequestError(`Unknown column ${filter.column}`)
        }

        const column = quote(filter.column)
        const comparison = comparisons[filter.operator]

        if (comparison !== undefined) {
            values.push(singleValue(filter))
            parts.push(`${column} ${comparison} ?`)
            continue
        }

        switch (filter.operator) {
            case 'contains':
                values.push(`%${likeEscape(singleValue(filter))}%`)
                parts.push(`CAST(${column} AS TEXT) LIKE ? ESCAPE '\\'`)
                break
            case 'startsWith':
                values.push(`${likeEscape(singleValue(filter))}%`)
                parts.push(`CAST(${column} AS TEXT) LIKE ? ESCAPE '\\'`)
                break
            case 'null':
                parts.push(`${column} IS NULL`)
                break
            case 'notNull':
                parts.push(`${column} IS NOT NULL`)
                break
            case 'in':
            case 'notIn': {
                const list = listValue(filter)
                const keyword = filter.operator === 'in' ? 'IN' : 'NOT IN'
                values.push(...list)
                parts.push(`${column} ${keyword} (${list.map(() => '?').join(', ')})`)
                break
            }

            case 'between':
                values.push(...rangeValue(filter))
                parts.push(`${column} BETWEEN ? AND ?`)
                break

            default:
                throw new InvalidRequestError(`Unknown operator ${String(filter.operator)}`)
        }
    }

    return parts.join(' AND ')
}

export const readRows = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    request: RowsRequest,
): RowsPage => {
    const columnNames = structure.columns.map((column) => column.name)
    const columns = new Set(columnNames)

    if (request.sort !== null && ! columns.has(request.sort)) {
        throw new InvalidRequestError(`Unknown column ${request.sort}`)
    }

    const primaryKey = structure.primaryKey
    const keyset = primaryKey.length > 0 && (request.sort === null || (primaryKey.length === 1
        && request.sort === primaryKey[0]))
    const values: unknown[] = []
    const where = buildWhere(request.filters, columns, values)
    const conditions = where === '' ? [] : [where]
    const direction = request.direction.toUpperCase()
    let orderBy: string[]

    if (keyset) {
        orderBy = primaryKey.map((key) => `${quote(key)} ${direction}`)

        if (request.after !== null) {
            if (request.after.length !== primaryKey.length) {
                throw new InvalidRequestError('Cursor does not match the primary key')
            }

            values.push(...request.after)
            conditions.push(`(${primaryKey.map(quote).join(', ')}) ${request.direction === 'asc' ? '>' : '<'} `
                + `(${request.after.map(() => '?').join(', ')})`)
        }
    } else {
        orderBy = request.sort === null ? [] : [`${quote(request.sort)} ${direction}`]
        orderBy.push(...primaryKey.map(quote))
    }

    const limit = Math.min(Math.max(request.limit, 1), 1000)
    const sql = [
        `SELECT ${columnNames.map(quote).join(', ')} FROM ${quote(structure.table.name)}`,
        conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`,
        orderBy.length === 0 ? '' : `ORDER BY ${orderBy.join(', ')}`,
        `LIMIT ${limit + 1}`,
        keyset ? '' : `OFFSET ${Math.max(request.offset, 0)}`,
    ].filter((part) => part !== '').join(' ')
    const raw = all(client.read(database), sql, values)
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
        sql: formatSql(sql, values),
    }
}

export const countRows = (client: SqliteClient, database: string, structure: TableStructure, filters: Filter[]):
    number => {
    const values: unknown[] = []
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)), values)

    return Number(all<{
        total: number
    }>(client.read(database), `SELECT count(*) AS total FROM ${quote(structure.table.name)}`
        + (where === '' ? '' : ` WHERE ${where}`), values)[0].total)
}

export const valueCounts = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
): ValueCounts => {
    const values: unknown[] = []
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quote(knownColumn(column, columns))
    const where = buildWhere(filters, columns, values)
    const rows = all<Record<string, unknown>>(client.read(database), `SELECT ${name} AS value, count(*) AS total`
        + ` FROM ${quote(structure.table.name)}${where === '' ? '' : ` WHERE ${where}`}`
        + ` GROUP BY ${name} ORDER BY total DESC, ${name} LIMIT ${valueCountLimit + 1}`, values)

    return countsFrom(rows.map(normalizeRow))
}

export const valueRange = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
): ValueRange => {
    const values: unknown[] = []
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quote(knownColumn(column, columns))
    const where = buildWhere(filters, columns, values)
    const rows = all<Record<string, unknown>>(client.read(database), `SELECT min(${name}) AS min, max(${name}) AS max`
        + ` FROM ${quote(structure.table.name)}${where === '' ? '' : ` WHERE ${where}`}`, values)

    return rangeFrom(rows.map(normalizeRow)[0])
}

export const referencingRows = (client: SqliteClient, database: string, structure: TableStructure, row: Row):
    Reference[] => {
    const result: Reference[] = []
    const cap = 1000

    for (const key of structure.referencedBy) {
        const values = key.referencedColumns.map((column) => row[column])

        if (values.some((value) => value === null || value === undefined)) {
            continue
        }

        const count = Number(all<{
            total: number
        }>(client.read(database), `SELECT count(*) AS total FROM (SELECT 1 FROM ${quote(key.table)} WHERE `
            + `${key.columns.map((column) => `${quote(column)} = ?`).join(' AND ')} LIMIT ${cap + 1})`, values)[0]
            .total)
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

const textTypes = new Set(['char', 'varchar', 'text', 'json', 'uuid', 'enum'])

const numberTypes = new Set(['int', 'integer', 'tinyint', 'smallint', 'mediumint', 'bigint', 'real', 'double',
    'float', 'numeric', 'decimal'])

const dateTypes = new Set(['date', 'datetime', 'timestamp'])

const searchable = (columns: Column[], term: string, exact: boolean): Column[] => {
    const numeric = /^-?\d+(\.\d+)?$/.test(term)
    const date = /^\d{4}-\d{2}-\d{2}/.test(term)

    return columns.filter((column) => textTypes.has(column.dataType)
        || (exact && numeric && numberTypes.has(column.dataType))
        || (date && dateTypes.has(column.dataType)))
}

export const searchDatabase = (client: SqliteClient, database: string, term: string, exact: boolean): SearchHit[] => {
    const columns = listColumns(client, database)
    const hits: SearchHit[] = []
    const perTable = 20

    for (const table of listTables(client, database).filter((item) => item.type === 'table')) {
        const tableColumns = columns.get(table.name) ?? []
        const matching = searchable(tableColumns, term, exact)

        if (matching.length === 0) {
            continue
        }

        const primaryKey = tableColumns.filter((column) => column.key === 'PRI').map((column) => column.name)
        const shown = [...new Set([...primaryKey, ...matching.map((column) => column.name)])]
        const values: unknown[] = []
        const condition = matching.map((column) => {
            const name = quote(column.name)

            if (dateTypes.has(column.dataType)) {
                values.push(`${term}%`)

                return `CAST(${name} AS TEXT) LIKE ?`
            }

            if (! exact && textTypes.has(column.dataType)) {
                values.push(`%${likeEscape(term)}%`)

                return `CAST(${name} AS TEXT) LIKE ? ESCAPE '\\'`
            }

            values.push(term)

            return `${name} = ?`
        }).join(' OR ')

        try {
            const rows = all(client.read(database), `SELECT ${shown.map(quote).join(', ')} FROM ${quote(table.name)} `
                + `WHERE ${condition} LIMIT ${perTable + 1}`, values)

            if (rows.length > 0) {
                hits.push({
                    table: table.name,
                    columns: shown,
                    primaryKey,
                    rows: rows.slice(0, perTable).map(normalizeRow),
                    limited: rows.length > perTable,
                    error: null,
                })
            }
        } catch (error) {
            hits.push({
                table: table.name,
                columns: shown,
                primaryKey,
                rows: [],
                limited: false,
                error: (error as Error).message,
            })
        }
    }

    return hits
}
