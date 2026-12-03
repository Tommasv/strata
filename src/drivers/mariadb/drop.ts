import type { ResultSetHeader } from 'mysql2'
import { format, type SqlValue } from 'mysql2'
import { assertWritable, isSnapshotDatabase, isSystemDatabase } from '../../access.js'
import { qualified, quoteIdentifier } from '../../sql.js'
import { InvalidRequestError } from '../errors.js'
import type { TableAction, TablePlan, TableStructure } from '../types.js'
import { withConnection, type Client } from './client.js'
import { databaseExists, listTables, NotFoundError } from './introspect.js'
import { buildMutation } from './mutate.js'

export type { TableAction, TablePlan }

export const maxChangedRows = 1000

export const dropDatabaseSql = (database: string): string => `DROP DATABASE ${quoteIdentifier(database)}`

export const dropDatabase = async (client: Client, database: string): Promise<string> => {
    if (isSystemDatabase(database) || isSnapshotDatabase(database)) {
        throw new InvalidRequestError(`${database} cannot be deleted here`)
    }

    assertWritable(client.config, database)

    if (! await databaseExists(client, database)) {
        throw new NotFoundError(`Database ${database} does not exist`)
    }

    const sql = dropDatabaseSql(database)
    await client.pool.query(sql)

    return sql
}

export const planTables = async (
    client: Client,
    database: string,
    names: string[],
    action: TableAction,
    ignoreForeignKeys: boolean,
): Promise<TablePlan> => {
    if (action !== 'drop' && action !== 'truncate') {
        throw new InvalidRequestError('action must be drop or truncate')
    }

    const wanted = [...new Set(names)]

    if (wanted.length === 0) {
        throw new InvalidRequestError('Select at least one table')
    }

    const known = new Map((await listTables(client, database)).map((table) => [table.name, table]))
    const missing = wanted.filter((name) => ! known.has(name))

    if (missing.length > 0) {
        throw new NotFoundError(`Unknown table ${missing.join(', ')}`)
    }

    const views = wanted.filter((name) => known.get(name)?.type === 'view')
    const tables = wanted.filter((name) => known.get(name)?.type !== 'view')

    if (action === 'truncate' && views.length > 0) {
        throw new InvalidRequestError(`Views cannot be emptied: ${views.join(', ')}`)
    }

    const statements = action === 'truncate'
        ? tables.map((name) => `TRUNCATE TABLE ${qualified(database, name)}`)
        : [
            ...tables.length > 0
                ? [`DROP TABLE ${tables.map((name) => qualified(database, name)).join(', ')}`]
                : [],
            ...views.length > 0 ? [`DROP VIEW ${views.map((name) => qualified(database, name)).join(', ')}`] : [],
        ]

    return {
        statements: ignoreForeignKeys
            ? ['SET FOREIGN_KEY_CHECKS = 0', ...statements, 'SET FOREIGN_KEY_CHECKS = 1']
            : statements,
        tables: wanted,
        cascaded: [],
    }
}

export const runTablePlan = async (client: Client, plan: TablePlan): Promise<void> => {
    await withConnection(client, async (connection) => {
        try {
            for (const statement of plan.statements) {
                await connection.query(statement)
            }
        } finally {
            await connection.query('SET FOREIGN_KEY_CHECKS = 1')
        }
    })
}

const rowStatements = (
    database: string,
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
) => {
    if (keys.length === 0) {
        throw new InvalidRequestError('Select at least one row')
    }

    if (keys.length > maxChangedRows) {
        throw new InvalidRequestError(`Change at most ${maxChangedRows} rows at once`)
    }

    return keys.map((key) => buildMutation(database, structure, values === null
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
    database: string,
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): string[] => rowStatements(database, structure, keys, values)
    .map((statement) => format(statement.sql, statement.values as SqlValue[]))

export const changeRows = async (
    client: Client,
    database: string,
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): Promise<number> => {
    const statements = rowStatements(database, structure, keys, values)

    return withConnection(client, async (connection) => {
        await connection.beginTransaction()

        try {
            let changed = 0

            for (const statement of statements) {
                const [result] = await connection.query<ResultSetHeader>(statement.sql, statement.values)
                changed += result.affectedRows
            }

            await connection.commit()

            return changed
        } catch (error) {
            await connection.rollback()
            throw error
        }
    })
}
