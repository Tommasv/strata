import type { ResultSetHeader } from 'mysql2'
import { format, type SqlValue } from 'mysql2'
import { qualified, quoteIdentifier } from '../../sql.js'
import { ConflictError, InvalidRequestError } from '../errors.js'
import { assertMatched, changedColumns } from '../filteredChange.js'
import { boundValues, valueSlot, type SqlFunction } from '../sqlCall.js'
import type { Filter, Mutation, MutationResult, TableStructure } from '../types.js'
import { buildWhere } from './browse.js'
import { select, withConnection, type Client } from './client.js'

export { ConflictError }
export type { Mutation, MutationResult }

const calls: Record<SqlFunction, string> = {
    now: 'NOW()',
    currentDate: 'CURDATE()',
    currentTime: 'CURTIME()',
}

const slot = (value: unknown): string => valueSlot(value, calls, () => '?')

const checkColumns = (structure: TableStructure, names: string[]): void => {
    const known = new Map(structure.columns.map((column) => [column.name, column]))

    for (const name of names) {
        const column = known.get(name)

        if (column === undefined) {
            throw new InvalidRequestError(`Unknown column ${name}`)
        }

        if (column.generated) {
            throw new InvalidRequestError(`Column ${name} is generated and cannot be written`)
        }
    }
}

const keyCondition = (structure: TableStructure, key: Record<string, unknown>): {
    sql: string
    values: unknown[]
} => {
    if (structure.primaryKey.length === 0) {
        throw new InvalidRequestError('Rows of a table without a primary key can only be read')
    }

    for (const column of structure.primaryKey) {
        if (! (column in key) || key[column] === null || key[column] === undefined) {
            throw new InvalidRequestError(`Missing primary key value for ${column}`)
        }
    }

    return {
        sql: structure.primaryKey.map((column) => `${quoteIdentifier(column)} = ?`).join(' AND '),
        values: structure.primaryKey.map((column) => key[column]),
    }
}

export const buildMutation = (
    database: string,
    structure: TableStructure,
    mutation: Mutation,
): {
    sql: string
    values: unknown[]
} => {
    const table = qualified(database, structure.table.name)
    const names = Object.keys(mutation.values)
    checkColumns(structure, names)

    if (mutation.action === 'insert') {
        if (names.length === 0) {
            return {
                sql: `INSERT INTO ${table} () VALUES ()`,
                values: [],
            }
        }

        return {
            sql: `INSERT INTO ${table} (${names.map(quoteIdentifier).join(', ')}) VALUES (${names
                .map((name) => slot(mutation.values[name])).join(', ')})`,
            values: boundValues(names.map((name) => mutation.values[name])),
        }
    }

    const condition = keyCondition(structure, mutation.key)

    if (mutation.action === 'delete') {
        return {
            sql: `DELETE FROM ${table} WHERE ${condition.sql} LIMIT 1`,
            values: condition.values,
        }
    }

    if (names.length === 0) {
        throw new InvalidRequestError('Nothing to update')
    }

    const expected = Object.keys(mutation.expected ?? {})
    checkColumns(structure, expected)
    const guard = expected.map((name) => ` AND ${quoteIdentifier(name)} <=> ?`).join('')

    return {
        sql: `UPDATE ${table} SET ${names.map((name) => `${quoteIdentifier(name)} = ${slot(mutation.values[name])}`)
            .join(', ')}`
            + ` WHERE ${condition.sql}${guard} LIMIT 1`,
        values: [
            ...boundValues(names.map((name) => mutation.values[name])),
            ...condition.values,
            ...expected.map((name) => mutation.expected?.[name]),
        ],
    }
}

export const previewMutation = (database: string, structure: TableStructure, mutation: Mutation): string => {
    const built = buildMutation(database, structure, mutation)

    return format(built.sql, built.values as SqlValue[])
}

export const applyMutation = async (
    client: Client,
    database: string,
    structure: TableStructure,
    mutation: Mutation,
): Promise<MutationResult> => {
    const built = buildMutation(database, structure, mutation)

    return withConnection(client, async (connection) => {
        await connection.beginTransaction()

        try {
            const [result] = await connection.query<ResultSetHeader>(built.sql, built.values)

            if (mutation.action === 'update' && mutation.expected !== undefined && result.affectedRows === 0) {
                throw new ConflictError('The row was changed or deleted since it was loaded; reload and try again')
            }

            await connection.commit()

            return {
                sql: format(built.sql, built.values as SqlValue[]),
                affectedRows: result.affectedRows,
                insertId: result.insertId === 0 ? null : result.insertId,
            }
        } catch (error) {
            await connection.rollback()
            throw error
        }
    })
}

const insertChunk = 500

export const insertRows = async (
    client: Client,
    database: string,
    structure: TableStructure,
    columns: string[],
    rows: unknown[][],
    ignoreDuplicates: boolean,
): Promise<number> => {
    checkColumns(structure, columns)
    const sql = `INSERT ${ignoreDuplicates ? 'IGNORE ' : ''}INTO ${qualified(database, structure.table.name)} `
        + `(${columns.map(quoteIdentifier).join(', ')}) VALUES ?`

    return withConnection(client, async (connection) => {
        await connection.beginTransaction()

        try {
            let inserted = 0

            for (let start = 0; start < rows.length; start += insertChunk) {
                const [result] = await connection.query<ResultSetHeader>(sql, [rows.slice(start, start + insertChunk)])
                inserted += result.affectedRows
            }

            await connection.commit()

            return inserted
        } catch (error) {
            await connection.rollback()
            throw error
        }
    })
}

const buildFilteredChange = (
    database: string,
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
): {
    sql: string
    values: unknown[]
    lock: string
    lockValues: unknown[]
} => {
    const names = changedColumns(structure, values)
    checkColumns(structure, names)
    const table = qualified(database, structure.table.name)
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)))
    const condition = where.sql === '' ? '' : ` WHERE ${where.sql}`
    const lock = `SELECT COUNT(*) AS total FROM ${table}${condition} FOR UPDATE`

    if (values === null) {
        return {
            sql: `DELETE FROM ${table}${condition}`,
            values: where.values,
            lock,
            lockValues: where.values,
        }
    }

    return {
        sql: `UPDATE ${table} SET ${names.map((name) => `${quoteIdentifier(name)} = ${slot(values[name])}`)
            .join(', ')}${condition}`,
        values: [
            ...boundValues(names.map((name) => values[name])),
            ...where.values,
        ],
        lock,
        lockValues: where.values,
    }
}

export const previewFilteredChange = (
    database: string,
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
): string => {
    const built = buildFilteredChange(database, structure, filters, values)

    return format(built.sql, built.values as SqlValue[])
}

export const changeFilteredRows = async (
    client: Client,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
    expected: number,
): Promise<number> => {
    const built = buildFilteredChange(database, structure, filters, values)

    return withConnection(client, async (connection) => {
        await connection.beginTransaction()

        try {
            const locked = await select<{
                total: string
            }>(connection, built.lock, built.lockValues)
            const matched = Number(locked[0].total)
            assertMatched(matched, expected)
            const [result] = await connection.query<ResultSetHeader>(built.sql, built.values)

            if (values === null) {
                assertMatched(result.affectedRows, expected)
            }

            await connection.commit()

            return matched
        } catch (error) {
            await connection.rollback()
            throw error
        }
    })
}
