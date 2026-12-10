import { format, type SqlValue } from 'mysql2'
import { qualified, quoteIdentifier } from '../../sql.js'
import { InvalidRequestError } from '../errors.js'
import { countsFrom, knownColumn, listValue, rangeFrom, rangeValue, valueCountLimit } from '../filterValues.js'
import type {
    Filter,
    Reference,
    Row,
    RowsPage,
    RowsRequest,
    TableStructure,
    ValueCounts,
    ValueRange,
} from '../types.js'
import { normalizeRow, select, withConnection, withTimeout, type Client } from './client.js'

export { InvalidRequestError }
export type { Reference }

const likeEscape = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const singleValue = (filter: Filter): string => {
    if (typeof filter.value !== 'string') {
        throw new InvalidRequestError(`Filter on ${filter.column} needs a single value`)
    }

    return filter.value
}

export const buildWhere = (filters: Filter[], columns: Set<string>): {
    sql: string
    values: unknown[]
} => {
    const parts: string[] = []
    const values: unknown[] = []

    for (const filter of filters) {
        if (! columns.has(filter.column)) {
            throw new InvalidRequestError(`Unknown column ${filter.column}`)
        }

        const column = quoteIdentifier(filter.column)

        switch (filter.operator) {
            case 'eq':
                parts.push(`${column} = ?`)
                values.push(singleValue(filter))
                break
            case 'neq':
                parts.push(`${column} <> ?`)
                values.push(singleValue(filter))
                break
            case 'contains':
                parts.push(`${column} LIKE ?`)
                values.push(`%${likeEscape(singleValue(filter))}%`)
                break
            case 'startsWith':
                parts.push(`${column} LIKE ?`)
                values.push(`${likeEscape(singleValue(filter))}%`)
                break
            case 'gt':
                parts.push(`${column} > ?`)
                values.push(singleValue(filter))
                break
            case 'gte':
                parts.push(`${column} >= ?`)
                values.push(singleValue(filter))
                break
            case 'lt':
                parts.push(`${column} < ?`)
                values.push(singleValue(filter))
                break
            case 'lte':
                parts.push(`${column} <= ?`)
                values.push(singleValue(filter))
                break
            case 'null':
                parts.push(`${column} IS NULL`)
                break
            case 'notNull':
                parts.push(`${column} IS NOT NULL`)
                break
            case 'in':
                parts.push(`${column} IN (?)`)
                values.push(listValue(filter))
                break
            case 'notIn':
                parts.push(`${column} NOT IN (?)`)
                values.push(listValue(filter))
                break
            case 'between':
                parts.push(`${column} BETWEEN ? AND ?`)
                values.push(...rangeValue(filter))
                break

            default:
                throw new InvalidRequestError(`Unknown operator ${String(filter.operator)}`)
        }
    }

    return {
        sql: parts.length === 0 ? '' : parts.join(' AND '),
        values,
    }
}

const keysetCondition = (
    keys: string[],
    after: unknown[],
    direction: 'asc' | 'desc',
): {
    sql: string
    values: unknown[]
} => {
    const operator = direction === 'asc' ? '>' : '<'
    const parts: string[] = []
    const values: unknown[] = []

    keys.forEach((key, index) => {
        const equalities = keys.slice(0, index).map((previous) => `${quoteIdentifier(previous)} = ?`)
        parts.push(`(${[...equalities, `${quoteIdentifier(key)} ${operator} ?`].join(' AND ')})`)
        values.push(...after.slice(0, index), after[index])
    })

    return {
        sql: `(${parts.join(' OR ')})`,
        values,
    }
}

export const readRows = async (
    client: Client,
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
    const where = buildWhere(request.filters, columns)
    const conditions = where.sql === '' ? [] : [where.sql]
    const values = [...where.values]
    let orderBy: string[]

    if (keyset) {
        orderBy = primaryKey.map((key) => `${quoteIdentifier(key)} ${request.direction.toUpperCase()}`)

        if (request.after !== null) {
            if (request.after.length !== primaryKey.length) {
                throw new InvalidRequestError('Cursor does not match the primary key')
            }

            const condition = keysetCondition(primaryKey, request.after, request.direction)
            conditions.push(condition.sql)
            values.push(...condition.values)
        }
    } else {
        orderBy = request.sort === null ? [] : [`${quoteIdentifier(request.sort)} ${request.direction.toUpperCase()}`]
        orderBy.push(...primaryKey.map((key) => quoteIdentifier(key)))
    }

    const limit = Math.min(Math.max(request.limit, 1), 1000)
    const sql = [
        `SELECT * FROM ${qualified(database, structure.table.name)}`,
        conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`,
        orderBy.length === 0 ? '' : `ORDER BY ${orderBy.join(', ')}`,
        `LIMIT ${limit + 1}`,
        keyset ? '' : `OFFSET ${Math.max(request.offset, 0)}`,
    ].filter((part) => part !== '').join(' ')
    const raw = await withConnection(client, (connection) => withTimeout(
        connection,
        timeoutSeconds,
        () => select<Record<string, unknown>>(connection, sql, values),
    ))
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
        sql: format(sql, values as SqlValue[]),
    }
}

export const countRows = async (
    client: Client,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<number> => {
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)))
    const sql = `SELECT COUNT(*) AS total FROM ${qualified(database, structure.table.name)}`
        + (where.sql === '' ? '' : ` WHERE ${where.sql}`)
    const rows = await withConnection(client, (connection) => withTimeout(
        connection,
        timeoutSeconds,
        () => select<{
            total: string
        }>(connection, sql, where.values),
    ))

    return Number(rows[0].total)
}

export const valueCounts = async (
    client: Client,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<ValueCounts> => {
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quoteIdentifier(knownColumn(column, columns))
    const where = buildWhere(filters, columns)
    const sql = `SELECT ${name} AS \`value\`, COUNT(*) AS total FROM ${qualified(database, structure.table.name)}`
        + (where.sql === '' ? '' : ` WHERE ${where.sql}`)
        + ` GROUP BY ${name} ORDER BY total DESC, ${name} LIMIT ${valueCountLimit + 1}`
    const rows = await withConnection(client, (connection) => withTimeout(
        connection,
        timeoutSeconds,
        () => select<Record<string, unknown>>(connection, sql, where.values),
    ))

    return countsFrom(rows.map(normalizeRow))
}

export const valueRange = async (
    client: Client,
    database: string,
    structure: TableStructure,
    column: string,
    filters: Filter[],
    timeoutSeconds: number,
): Promise<ValueRange> => {
    const columns = new Set(structure.columns.map((item) => item.name))
    const name = quoteIdentifier(knownColumn(column, columns))
    const where = buildWhere(filters, columns)
    const sql = `SELECT MIN(${name}) AS \`min\`, MAX(${name}) AS \`max\``
        + ` FROM ${qualified(database, structure.table.name)}`
        + (where.sql === '' ? '' : ` WHERE ${where.sql}`)
    const rows = await withConnection(client, (connection) => withTimeout(
        connection,
        timeoutSeconds,
        () => select<Record<string, unknown>>(connection, sql, where.values),
    ))

    return rangeFrom(rows.map(normalizeRow)[0])
}

export const referencingRows = async (
    client: Client,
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

        const conditions = key.columns.map((column) => `${quoteIdentifier(column)} = ?`).join(' AND ')
        const sql = `SELECT COUNT(*) AS total FROM (SELECT 1 FROM ${qualified(database, key.table)}`
            + ` WHERE ${conditions} LIMIT ${cap + 1}) AS limited`
        const rows = await withConnection(client, (connection) => withTimeout(
            connection,
            timeoutSeconds,
            () => select<{
                total: string
            }>(connection, sql, values),
        ))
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
