import { assertWritable, isSnapshotDatabase, isSystemDatabase } from '../../access.js'
import { DatabaseExistsError, InvalidRequestError, NotFoundError } from '../errors.js'
import type { Collation, TableAction, TablePlan, TableStructure, TableSummary } from '../types.js'
import { assertNoSessions } from './activity.js'
import { inTransaction, select, withConnection, type PgClient } from './client.js'
import { databaseExists, listForeignKeys, listTables } from './introspect.js'
import { tableNameOf } from './browse.js'
import { buildMutation, type BuiltStatement } from './mutate.js'
import { displayName, formatSql, literal, qualify, quote } from './sql.js'

export const maxChangedRows = 1000

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/

const providers: Record<string, string> = {
    b: 'builtin',
    c: 'libc',
    i: 'icu',
}

type CollationRow = {
    name: string
    provider: string
    locale: string
    isDefault: boolean
}

const collationRows = async (client: PgClient): Promise<CollationRow[]> => select<CollationRow>(
    client.pool(client.config.database),
    `
        WITH server AS (
            SELECT datlocprovider AS provider,
                coalesce(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale', datcollate) AS locale
            FROM pg_database d WHERE datname = 'template0'
        ), available AS (
            SELECT DISTINCT ON (c.collprovider,
                    coalesce(to_jsonb(c) ->> 'colllocale', to_jsonb(c) ->> 'colliculocale', c.collcollate))
                c.collname AS name, c.collprovider AS provider,
                coalesce(to_jsonb(c) ->> 'colllocale', to_jsonb(c) ->> 'colliculocale', c.collcollate) AS locale
            FROM pg_collation c
            WHERE c.collnamespace = 'pg_catalog'::regnamespace
                AND (c.collencoding IN (-1, 6) OR c.collencoding = (SELECT encoding FROM pg_database
                    WHERE datname = 'template0'))
                AND (c.collprovider IN ('b', 'c') OR c.collname ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?-x-icu$')
            ORDER BY c.collprovider,
                coalesce(to_jsonb(c) ->> 'colllocale', to_jsonb(c) ->> 'colliculocale', c.collcollate), c.collname
        )
        SELECT a.name, a.provider, a.locale,
            (a.provider = s.provider AND (a.locale = s.locale OR replace(a.locale, '-', '_') = s.locale)) AS "isDefault"
        FROM available a CROSS JOIN server s
        WHERE a.locale IS NOT NULL AND a.locale <> '' AND a.provider IN ('b', 'c', 'i')
        ORDER BY 4 DESC, a.provider = 'i' DESC, a.locale
    `,
)

export const listCollations = async (client: PgClient): Promise<Collation[]> => {
    const rows = await collationRows(client)
    const marked = rows.findIndex((row) => row.isDefault)

    return rows.map((row, index) => ({
        name: row.name,
        charset: providers[row.provider],
        isDefault: index === marked,
    }))
}

const localeClause = (row: CollationRow): string => {
    if (row.provider === 'i') {
        return `LOCALE_PROVIDER icu ICU_LOCALE ${literal(row.locale)}`
    }

    if (row.provider === 'b') {
        return `LOCALE_PROVIDER builtin BUILTIN_LOCALE ${literal(row.locale)}`
    }

    return `LOCALE_PROVIDER libc LOCALE ${literal(row.locale)}`
}

export const createDatabaseSql = async (client: PgClient, name: string, collation: string): Promise<string> => {
    if (collation === '') {
        return `CREATE DATABASE ${quote(name)}`
    }

    const known = (await collationRows(client)).find((row) => row.name === collation)

    if (known === undefined) {
        throw new InvalidRequestError(`Unknown collation ${collation}`)
    }

    return `CREATE DATABASE ${quote(name)} TEMPLATE template0 ENCODING 'UTF8' ${localeClause(known)}`
}

export const createDatabase = async (client: PgClient, name: string, collation: string): Promise<void> => {
    if (! namePattern.test(name)) {
        throw new InvalidRequestError('Use 1–63 letters, digits, underscores or dashes for the database name')
    }

    if (isSystemDatabase(name, 'postgres') || isSnapshotDatabase(name)) {
        throw new InvalidRequestError(`${name} is a reserved name`)
    }

    assertWritable(client.config, name)

    if (await databaseExists(client, name)) {
        throw new DatabaseExistsError(`Database ${name} already exists`)
    }

    await client.pool(client.config.database).query(await createDatabaseSql(client, name, collation))
}

export const dropDatabaseSql = (database: string): string => `DROP DATABASE ${quote(database)}`

export const dropDatabase = async (client: PgClient, database: string): Promise<string> => {
    if (isSystemDatabase(database, 'postgres') || isSnapshotDatabase(database)) {
        throw new InvalidRequestError(`${database} cannot be deleted here`)
    }

    assertWritable(client.config, database)

    if (! await databaseExists(client, database)) {
        throw new NotFoundError(`Database ${database} does not exist`)
    }

    await assertNoSessions(client, [database], 'Deleting the database')
    const sql = dropDatabaseSql(database)
    await client.pool(client.config.database).query(sql)

    return sql
}

export const planTables = async (
    client: PgClient,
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

    const chosen = wanted.map((name) => known.get(name) as TableSummary)
    const qualified = (table: TableSummary) => qualify(tableNameOf(table))
    const views = chosen.filter((table) => table.type === 'view')
    const tables = chosen.filter((table) => table.type !== 'view')

    if (action === 'truncate' && views.length > 0) {
        throw new InvalidRequestError(`Views cannot be emptied: ${views.map((view) => view.name).join(', ')}`)
    }

    const cascaded = ignoreForeignKeys
        ? await cascadedObjects(client, database, chosen, action)
        : []
    const cascade = ignoreForeignKeys ? ' CASCADE' : ''
    const statements = action === 'truncate'
        ? [`TRUNCATE TABLE ${tables.map(qualified).join(', ')} RESTART IDENTITY${cascade}`]
        : [
            ...views.length > 0 ? [`DROP VIEW ${views.map(qualified).join(', ')}${cascade}`] : [],
            ...tables.length > 0 ? [`DROP TABLE ${tables.map(qualified).join(', ')}${cascade}`] : [],
        ]

    return {
        statements,
        tables: wanted,
        cascaded,
    }
}

const cascadedObjects = async (client: PgClient, database: string, chosen: TableSummary[], action: TableAction):
    Promise<string[]> => {
    const names = chosen.map((table) => table.name)
    const keys = await listForeignKeys(client, database)

    if (action === 'drop') {
        const views = await select<{
            schema: string
            name: string
        }>(client.pool(database), `
            WITH RECURSIVE dependent AS (
                SELECT DISTINCT r.ev_class AS oid
                FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
                WHERE d.classid = 'pg_rewrite'::regclass AND d.refobjid = ANY($1::regclass[])
                    AND r.ev_class <> d.refobjid
                UNION
                SELECT r.ev_class
                FROM dependent p JOIN pg_depend d ON d.refobjid = p.oid
                JOIN pg_rewrite r ON r.oid = d.objid
                WHERE d.classid = 'pg_rewrite'::regclass AND r.ev_class <> d.refobjid
            )
            SELECT n.nspname AS schema, c.relname AS name
            FROM dependent JOIN pg_class c ON c.oid = dependent.oid JOIN pg_namespace n ON n.oid = c.relnamespace
            ORDER BY 1, 2
        `, [chosen.map((table) => qualify(tableNameOf(table)))])

        return [
            ...keys.filter((key) => names.includes(key.referencedTable) && ! names.includes(key.table))
                .map((key) => `foreign key ${key.name} on ${key.table}`),
            ...views.map((view) => displayName(view.schema, view.name)).filter((name) => ! names.includes(name))
                .map((name) => `view ${name}`),
        ]
    }

    const emptied = new Set(names)
    let grown = true

    while (grown) {
        grown = false

        for (const key of keys) {
            if (emptied.has(key.referencedTable) && ! emptied.has(key.table)) {
                emptied.add(key.table)
                grown = true
            }
        }
    }

    return [...emptied].filter((name) => ! names.includes(name)).sort()
}

export const runTablePlan = async (client: PgClient, database: string, plan: TablePlan): Promise<void> => {
    await withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        for (const statement of plan.statements) {
            await connection.query(statement)
        }
    }))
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

export const changeRows = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    keys: Array<Record<string, unknown>>,
    values: Record<string, unknown> | null,
): Promise<number> => {
    const statements = rowStatements(structure, keys, values)

    return withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        let changed = 0

        for (const statement of statements) {
            changed += (await connection.query(statement.sql, statement.values)).rowCount ?? 0
        }

        return changed
    }))
}
