import { ConflictError, InvalidRequestError } from '../errors.js'
import { assertMatched, changedColumns } from '../filteredChange.js'
import { valueSlot, type SqlFunction } from '../sqlCall.js'
import type { Filter, Mutation, MutationResult, TableStructure } from '../types.js'
import { buildWhere, tableNameOf } from './browse.js'
import { inTransaction, withConnection, type PgClient } from './client.js'
import { formatSql, Placeholders, qualify, quote } from './sql.js'

export type BuiltStatement = {
    sql: string
    values: unknown[]
}

const calls: Record<SqlFunction, string> = {
    now: 'now()',
    currentDate: 'CURRENT_DATE',
    currentTime: 'LOCALTIME',
}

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

const keyCondition = (structure: TableStructure, key: Record<string, unknown>, placeholders: Placeholders):
    string => {
    if (structure.primaryKey.length === 0) {
        throw new InvalidRequestError('Rows of a table without a primary key can only be read')
    }

    for (const column of structure.primaryKey) {
        if (! (column in key) || key[column] === null || key[column] === undefined) {
            throw new InvalidRequestError(`Missing primary key value for ${column}`)
        }
    }

    return structure.primaryKey.map((column) => `${quote(column)} = ${placeholders.add(key[column])}`).join(' AND ')
}

export const buildMutation = (structure: TableStructure, mutation: Mutation): BuiltStatement => {
    const table = qualify(tableNameOf(structure.table))
    const names = Object.keys(mutation.values)
    const placeholders = new Placeholders()
    checkColumns(structure, names)

    if (mutation.action === 'insert') {
        const returning = structure.primaryKey.length === 0
            ? ''
            : ` RETURNING ${structure.primaryKey.map(quote).join(', ')}`

        if (names.length === 0) {
            return {
                sql: `INSERT INTO ${table} DEFAULT VALUES${returning}`,
                values: [],
            }
        }

        const values = names.map((name) => valueSlot(mutation.values[name], calls,
            () => placeholders.add(mutation.values[name])))

        return {
            sql: `INSERT INTO ${table} (${names.map(quote).join(', ')}) VALUES (${values.join(', ')})${returning}`,
            values: placeholders.values,
        }
    }

    if (mutation.action === 'delete') {
        const condition = keyCondition(structure, mutation.key, placeholders)

        return {
            sql: `DELETE FROM ${table} WHERE ${condition}`,
            values: placeholders.values,
        }
    }

    if (names.length === 0) {
        throw new InvalidRequestError('Nothing to update')
    }

    const expected = Object.keys(mutation.expected ?? {})
    checkColumns(structure, expected)
    const assignments = names.map((name) => `${quote(name)} = ${valueSlot(mutation.values[name], calls,
        () => placeholders.add(mutation.values[name]))}`)
    const condition = keyCondition(structure, mutation.key, placeholders)
    const guard = expected.map((name) => ` AND ${quote(name)} IS NOT DISTINCT FROM `
        + placeholders.add(mutation.expected?.[name])).join('')

    return {
        sql: `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${condition}${guard}`,
        values: placeholders.values,
    }
}

export const previewMutation = (structure: TableStructure, mutation: Mutation): string => {
    const built = buildMutation(structure, mutation)

    return formatSql(built.sql, built.values)
}

export const applyMutation = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    mutation: Mutation,
): Promise<MutationResult> => {
    const built = buildMutation(structure, mutation)

    return withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        const result = await connection.query(built.sql, built.values)
        const affected = result.rowCount ?? 0

        if (mutation.action === 'update' && mutation.expected !== undefined && affected === 0) {
            throw new ConflictError('The row was changed or deleted since it was loaded; reload and try again')
        }

        if (mutation.action !== 'insert' && affected > 1) {
            throw new ConflictError(`The change would touch ${affected} rows; nothing was changed`)
        }

        const inserted = mutation.action === 'insert' && structure.primaryKey.length === 1
            ? Number((result.rows[0] as Record<string, unknown> | undefined)?.[structure.primaryKey[0]])
            : Number.NaN

        return {
            sql: formatSql(built.sql, built.values),
            affectedRows: affected,
            insertId: Number.isSafeInteger(inserted) ? inserted : null,
        }
    }))
}

const insertParameters = 30000

export const insertRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    columns: string[],
    rows: unknown[][],
    ignoreDuplicates: boolean,
): Promise<number> => {
    checkColumns(structure, columns)
    const table = qualify(tableNameOf(structure.table))
    const chunk = Math.max(1, Math.floor(insertParameters / Math.max(1, columns.length)))

    return withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        let inserted = 0

        for (let start = 0; start < rows.length; start += chunk) {
            const placeholders = new Placeholders()
            const tuples = rows.slice(start, start + chunk)
                .map((row) => `(${row.map((value) => placeholders.add(value)).join(', ')})`)
            const result = await connection.query(`INSERT INTO ${table} (${columns.map(quote).join(', ')}) `
                + `VALUES ${tuples.join(', ')}${ignoreDuplicates ? ' ON CONFLICT DO NOTHING' : ''}`,
            placeholders.values)
            inserted += result.rowCount ?? 0
        }

        return inserted
    }))
}

const filteredCondition = (structure: TableStructure, filters: Filter[], placeholders: Placeholders): string => {
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)), placeholders)

    return where === '' ? '' : ` WHERE ${where}`
}

const buildFilteredChange = (
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
): BuiltStatement => {
    const names = changedColumns(structure, values)
    checkColumns(structure, names)
    const table = qualify(tableNameOf(structure.table))
    const placeholders = new Placeholders()

    if (values === null) {
        return {
            sql: `DELETE FROM ${table}${filteredCondition(structure, filters, placeholders)}`,
            values: placeholders.values,
        }
    }

    const assignments = names.map((name) => `${quote(name)} = ${valueSlot(values[name], calls,
        () => placeholders.add(values[name]))}`)

    return {
        sql: `UPDATE ${table} SET ${assignments.join(', ')}${filteredCondition(structure, filters, placeholders)}`,
        values: placeholders.values,
    }
}

export const previewFilteredChange = (
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
): string => {
    const built = buildFilteredChange(structure, filters, values)

    return formatSql(built.sql, built.values)
}

export const changeFilteredRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
    expected: number,
): Promise<number> => {
    const built = buildFilteredChange(structure, filters, values)
    const placeholders = new Placeholders()
    const lock = `SELECT count(*) AS total FROM (SELECT 1 FROM ${qualify(tableNameOf(structure.table))}`
        + `${filteredCondition(structure, filters, placeholders)} FOR UPDATE) AS locked`

    return withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        const locked = await connection.query<{
            total: string
        }>(lock, placeholders.values)
        assertMatched(Number(locked.rows[0].total), expected)
        const result = await connection.query(built.sql, built.values)
        assertMatched(result.rowCount ?? 0, expected)

        return expected
    }))
}
