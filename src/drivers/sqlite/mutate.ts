import { ConflictError, InvalidRequestError } from '../errors.js'
import { assertMatched, changedColumns } from '../filteredChange.js'
import { boundValues, valueSlot, type SqlFunction } from '../sqlCall.js'
import type { Filter, Mutation, MutationResult, TableStructure } from '../types.js'
import { buildWhere } from './browse.js'
import { all, bindable, inTransaction, type SqliteClient } from './client.js'
import { formatSql, quote } from './sql.js'

export const maxChangedRows = 1000

type BuiltStatement = {
    sql: string
    values: unknown[]
}

const calls: Record<SqlFunction, string> = {
    now: 'datetime(\'now\', \'localtime\')',
    currentDate: 'date(\'now\', \'localtime\')',
    currentTime: 'time(\'now\', \'localtime\')',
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

const keyCondition = (structure: TableStructure, key: Record<string, unknown>, values: unknown[]): string => {
    if (structure.primaryKey.length === 0) {
        throw new InvalidRequestError('Rows of a table without a primary key can only be read')
    }

    for (const column of structure.primaryKey) {
        if (! (column in key) || key[column] === null || key[column] === undefined) {
            throw new InvalidRequestError(`Missing primary key value for ${column}`)
        }
    }

    values.push(...structure.primaryKey.map((column) => key[column]))

    return structure.primaryKey.map((column) => `${quote(column)} = ?`).join(' AND ')
}

export const buildMutation = (structure: TableStructure, mutation: Mutation): BuiltStatement => {
    const table = quote(structure.table.name)
    const names = Object.keys(mutation.values)
    const values: unknown[] = []
    checkColumns(structure, names)

    if (mutation.action === 'insert') {
        if (names.length === 0) {
            return {
                sql: `INSERT INTO ${table} DEFAULT VALUES`,
                values,
            }
        }

        values.push(...boundValues(names.map((name) => mutation.values[name])))

        return {
            sql: `INSERT INTO ${table} (${names.map(quote).join(', ')}) VALUES (${names
                .map((name) => slot(mutation.values[name])).join(', ')})`,
            values,
        }
    }

    if (mutation.action === 'delete') {
        const condition = keyCondition(structure, mutation.key, values)

        return {
            sql: `DELETE FROM ${table} WHERE ${condition}`,
            values,
        }
    }

    if (names.length === 0) {
        throw new InvalidRequestError('Nothing to update')
    }

    const expected = Object.keys(mutation.expected ?? {})
    checkColumns(structure, expected)
    values.push(...boundValues(names.map((name) => mutation.values[name])))
    const assignments = names.map((name) => `${quote(name)} = ${slot(mutation.values[name])}`)
    const condition = keyCondition(structure, mutation.key, values)
    values.push(...expected.map((name) => mutation.expected?.[name]))

    return {
        sql: `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${condition}`
            + expected.map((name) => ` AND ${quote(name)} IS ?`).join(''),
        values,
    }
}

const run = (client: SqliteClient, database: string, statement: BuiltStatement) => client.open(database)
    .prepare(statement.sql).run(...statement.values.map(bindable))

export const previewMutation = (structure: TableStructure, mutation: Mutation): string => {
    const built = buildMutation(structure, mutation)

    return formatSql(built.sql, built.values)
}

export const applyMutation = (client: SqliteClient, database: string, structure: TableStructure, mutation: Mutation):
    MutationResult => {
    const built = buildMutation(structure, mutation)

    return inTransaction(client.open(database), () => {
        const result = run(client, database, built)

        if (mutation.action === 'update' && mutation.expected !== undefined && result.changes === 0) {
            throw new ConflictError('The row was changed or deleted since it was loaded; reload and try again')
        }

        if (mutation.action !== 'insert' && result.changes > 1) {
            throw new ConflictError(`The change would touch ${result.changes} rows; nothing was changed`)
        }

        const rowid = Number(result.lastInsertRowid)
        const integerKey = structure.primaryKey.length === 1 && structure.columns
            .find((column) => column.name === structure.primaryKey[0])?.extra.includes('auto_increment') === true
        const inserted = mutation.action === 'insert' && integerKey
            ? mutation.values[structure.primaryKey[0]] ?? rowid
            : null

        return {
            sql: formatSql(built.sql, built.values),
            affectedRows: result.changes,
            insertId: typeof inserted === 'number' && Number.isSafeInteger(inserted) ? inserted : null,
        }
    })
}

export const insertRows = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    columns: string[],
    rows: unknown[][],
    ignoreDuplicates: boolean,
): number => {
    checkColumns(structure, columns)
    const statement = client.open(database).prepare(`INSERT${ignoreDuplicates ? ' OR IGNORE' : ''} INTO `
        + `${quote(structure.table.name)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?')
            .join(', ')})`)

    return inTransaction(client.open(database), () => rows
        .reduce((inserted, row) => inserted + statement.run(...row.map(bindable)).changes, 0))
}

const rowStatements = (
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): BuiltStatement[] => {
    if (keys.length === 0) {
        throw new InvalidRequestError('Select at least one row')
    }

    if (keys.length > maxChangedRows) {
        throw new InvalidRequestError(`Change at most ${maxChangedRows} rows at once`)
    }

    return keys.map((key) => buildMutation(structure, values === null
        ? {
            action: 'delete',
            key,
            values: {},
        }
        : {
            action: 'update',
            key,
            values,
        }))
}

export const previewRowChanges = (
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): string[] => rowStatements(structure, keys, values).map((statement) => formatSql(statement.sql, statement.values))

export const changeRows = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): number => {
    const statements = rowStatements(structure, keys, values)

    return inTransaction(client.open(database), () => statements
        .reduce((changed, statement) => changed + run(client, database, statement).changes, 0))
}

const buildFilteredChange = (
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
): BuiltStatement & {
    count: BuiltStatement
} => {
    const names = changedColumns(structure, values)
    checkColumns(structure, names)
    const table = quote(structure.table.name)
    const whereValues: unknown[] = []
    const where = buildWhere(filters, new Set(structure.columns.map((column) => column.name)), whereValues)
    const condition = where === '' ? '' : ` WHERE ${where}`
    const count = {
        sql: `SELECT count(*) AS total FROM ${table}${condition}`,
        values: whereValues,
    }

    if (values === null) {
        return {
            sql: `DELETE FROM ${table}${condition}`,
            values: whereValues,
            count,
        }
    }

    return {
        sql: `UPDATE ${table} SET ${names.map((name) => `${quote(name)} = ${slot(values[name])}`).join(', ')}`
            + condition,
        values: [
            ...boundValues(names.map((name) => values[name])),
            ...whereValues,
        ],
        count,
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

export const changeFilteredRows = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    values: Record<string, unknown> | null,
    expected: number,
): number => {
    const built = buildFilteredChange(structure, filters, values)
    const connection = client.open(database)

    return inTransaction(connection, () => {
        assertMatched(Number(all<{
            total: number
        }>(connection, built.count.sql, built.count.values)[0].total), expected)
        assertMatched(run(client, database, built).changes, expected)

        return expected
    })
}
