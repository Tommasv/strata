import { isSnapshotDatabase, isSystemDatabase, writeBlockReason } from '../../access.js'
import { qualified } from '../../sql.js'
import type {
    CheckConstraint,
    Column,
    DatabaseSummary,
    ForeignKey,
    Index,
    Relations,
    TableStructure,
    TableSummary,
} from '../types.js'
import { NotFoundError } from '../errors.js'
import { select, type Client } from './client.js'

export { NotFoundError }

type SchemaRow = {
    name: string
    charset: string
    collation: string
    tables: number | null
    size_bytes: string | null
    estimated_rows: string | null
}

type TableRow = {
    TABLE_NAME: string
    TABLE_TYPE: string
    ENGINE: string | null
    TABLE_COLLATION: string | null
    TABLE_ROWS: string | null
    size_bytes: string | null
    AUTO_INCREMENT: string | null
    TABLE_COMMENT: string
}

type ColumnRow = {
    TABLE_NAME: string
    COLUMN_NAME: string
    ORDINAL_POSITION: number
    DATA_TYPE: string
    COLUMN_TYPE: string
    IS_NULLABLE: string
    COLUMN_DEFAULT: string | null
    COLUMN_KEY: string
    EXTRA: string
    IS_GENERATED: string
    GENERATION_EXPRESSION: string | null
    COLLATION_NAME: string | null
    CHARACTER_OCTET_LENGTH: string | null
    COLUMN_COMMENT: string
}

type IndexRow = {
    TABLE_NAME: string
    INDEX_NAME: string
    NON_UNIQUE: number
    INDEX_TYPE: string
    COLUMN_NAME: string
    SUB_PART: number | null
    CARDINALITY: string | null
}

export type ForeignKeyRow = {
    CONSTRAINT_NAME: string
    TABLE_SCHEMA: string
    TABLE_NAME: string
    COLUMN_NAME: string
    REFERENCED_TABLE_SCHEMA: string
    REFERENCED_TABLE_NAME: string
    REFERENCED_COLUMN_NAME: string
    UPDATE_RULE: string
    DELETE_RULE: string
}

const toNumber = (value: string | number | null): number => value === null ? 0 : Number(value)

const parallelReads = 5

export const eachDatabase = async <T>(
    databases: string[],
    read: (database: string) => Promise<T[]>,
): Promise<T[]> => {
    const results: T[][] = []
    let next = 0

    const worker = async (): Promise<void> => {
        while (next < databases.length) {
            const index = next
            next += 1
            results[index] = await read(databases[index])
        }
    }

    await Promise.all(Array.from({
        length: Math.min(parallelReads, databases.length),
    }, worker))

    return results.flat()
}

export const listDatabases = async (client: Client): Promise<DatabaseSummary[]> => {
    const schemas = (await select<Pick<SchemaRow, 'name' | 'charset' | 'collation'>>(client, `
        SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
        FROM information_schema.SCHEMATA
        ORDER BY SCHEMA_NAME
    `)).filter((schema) => ! isSnapshotDatabase(schema.name))
    const totals = new Map((await eachDatabase(schemas.map((schema) => schema.name), (database) =>
        select<Omit<SchemaRow, 'charset' | 'collation'>>(client, `
            SELECT ? AS name, COUNT(*) AS tables, SUM(DATA_LENGTH + INDEX_LENGTH) AS size_bytes,
                SUM(TABLE_ROWS) AS estimated_rows
            FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = ?
        `, [database, database]))).map((row) => [row.name, row]))
    const rows: SchemaRow[] = schemas.map((schema) => ({
        ...schema,
        tables: totals.get(schema.name)?.tables ?? 0,
        size_bytes: totals.get(schema.name)?.size_bytes ?? null,
        estimated_rows: totals.get(schema.name)?.estimated_rows ?? null,
    }))

    return rows
        .map((row) => {
            const reason = writeBlockReason(client.config, row.name)

            return {
                name: row.name,
                tables: Number(row.tables ?? 0),
                sizeBytes: toNumber(row.size_bytes),
                estimatedRows: toNumber(row.estimated_rows),
                charset: row.charset,
                collation: row.collation,
                writable: reason === null,
                writeBlockReason: reason,
                system: isSystemDatabase(row.name),
            }
        })
}

export const databaseExists = async (client: Client, database: string): Promise<boolean> => {
    const rows = await select<{
        name: string
    }>(
        client,
        'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
        [database],
    )

    return rows.length === 1
}

const tableType = (type: string): TableSummary['type'] => {
    if (type === 'VIEW' || type === 'SYSTEM VIEW') {
        return 'view'
    }

    if (type === 'SEQUENCE') {
        return 'sequence'
    }

    return 'table'
}

const mapTable = (row: TableRow): TableSummary => ({
    name: row.TABLE_NAME,
    schema: null,
    type: tableType(row.TABLE_TYPE),
    engine: row.ENGINE,
    collation: row.TABLE_COLLATION,
    estimatedRows: toNumber(row.TABLE_ROWS),
    sizeBytes: toNumber(row.size_bytes),
    autoIncrement: row.AUTO_INCREMENT === null ? null : Number(row.AUTO_INCREMENT),
    comment: row.TABLE_COMMENT,
})

const tableQuery = `
    SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_COLLATION, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH AS size_bytes,
        AUTO_INCREMENT, TABLE_COMMENT
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = ?
`

export const listTables = async (client: Client, database: string): Promise<TableSummary[]> => {
    const rows = await select<TableRow>(client, `${tableQuery} ORDER BY TABLE_NAME`, [database])

    return rows.map(mapTable)
}

export const listedOptions = (columnType: string): string[] | undefined => {
    if (! /^(enum|set)\(/i.test(columnType)) {
        return undefined
    }

    return [...columnType.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replaceAll('\'\'', '\''))
}

const mapColumn = (row: ColumnRow): Column => ({
    name: row.COLUMN_NAME,
    position: row.ORDINAL_POSITION,
    dataType: row.DATA_TYPE.toLowerCase(),
    columnType: row.COLUMN_TYPE,
    nullable: row.IS_NULLABLE === 'YES',
    defaultValue: row.COLUMN_DEFAULT,
    key: row.COLUMN_KEY,
    extra: row.EXTRA,
    generated: row.IS_GENERATED === 'ALWAYS',
    ...row.IS_GENERATED === 'ALWAYS' && row.GENERATION_EXPRESSION !== null ? {
        expression: row.GENERATION_EXPRESSION,
    } : {},
    collation: row.COLLATION_NAME,
    octetLength: row.CHARACTER_OCTET_LENGTH === null ? null : Number(row.CHARACTER_OCTET_LENGTH),
    comment: row.COLUMN_COMMENT,
    options: listedOptions(row.COLUMN_TYPE),
})

export const listColumns = async (client: Client, database: string): Promise<Map<string, Column[]>> => {
    const rows = await select<ColumnRow>(client, `
        SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT,
            COLUMN_KEY, EXTRA, IS_GENERATED, GENERATION_EXPRESSION, COLLATION_NAME, CHARACTER_OCTET_LENGTH,
            COLUMN_COMMENT
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_NAME, ORDINAL_POSITION
    `, [database])
    const result = new Map<string, Column[]>()

    for (const row of rows) {
        const columns = result.get(row.TABLE_NAME) ?? []
        columns.push(mapColumn(row))
        result.set(row.TABLE_NAME, columns)
    }

    return result
}

export const listIndexes = async (client: Client, database: string): Promise<Map<string, Index[]>> => {
    const rows = await select<IndexRow>(client, `
        SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, INDEX_TYPE, COLUMN_NAME, SUB_PART, CARDINALITY
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_NAME, INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX
    `, [database])
    const result = new Map<string, Index[]>()

    for (const row of rows) {
        const indexes = result.get(row.TABLE_NAME) ?? []
        let index = indexes.find((item) => item.name === row.INDEX_NAME)

        if (index === undefined) {
            index = {
                name: row.INDEX_NAME,
                primary: row.INDEX_NAME === 'PRIMARY',
                unique: Number(row.NON_UNIQUE) === 0,
                type: row.INDEX_TYPE,
                columns: [],
                subParts: [],
                cardinality: row.CARDINALITY === null ? null : Number(row.CARDINALITY),
            }
            indexes.push(index)
        }

        index.columns.push(row.COLUMN_NAME)
        index.subParts.push(row.SUB_PART)
        result.set(row.TABLE_NAME, indexes)
    }

    return result
}

const groupForeignKeys = (rows: ForeignKeyRow[]): ForeignKey[] => {
    const result = new Map<string, ForeignKey>()

    for (const row of rows) {
        const key = `${row.TABLE_SCHEMA}.${row.TABLE_NAME}.${row.CONSTRAINT_NAME}`
        const foreignKey = result.get(key) ?? {
            name: row.CONSTRAINT_NAME,
            table: row.TABLE_NAME,
            columns: [],
            referencedDatabase: row.REFERENCED_TABLE_SCHEMA,
            referencedTable: row.REFERENCED_TABLE_NAME,
            referencedColumns: [],
            onUpdate: row.UPDATE_RULE,
            onDelete: row.DELETE_RULE,
            inferred: false,
        }
        foreignKey.columns.push(row.COLUMN_NAME)
        foreignKey.referencedColumns.push(row.REFERENCED_COLUMN_NAME)
        result.set(key, foreignKey)
    }

    return [...result.values()]
}

export const foreignKeyRows = async (client: Client, database: string): Promise<ForeignKeyRow[]> => {
    const columns = await select<Omit<ForeignKeyRow, 'UPDATE_RULE' | 'DELETE_RULE'>>(client, `
        SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA,
            REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
        FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
    `, [database])
    const rules = await select<{
        TABLE_NAME: string
        CONSTRAINT_NAME: string
        UPDATE_RULE: string
        DELETE_RULE: string
    }>(client, `
        SELECT TABLE_NAME, CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE
        FROM information_schema.REFERENTIAL_CONSTRAINTS
        WHERE CONSTRAINT_SCHEMA = ?
    `, [database])
    const ruleOf = new Map(rules.map((rule) => [`${rule.TABLE_NAME}.${rule.CONSTRAINT_NAME}`, rule]))

    return columns.flatMap((row) => {
        const rule = ruleOf.get(`${row.TABLE_NAME}.${row.CONSTRAINT_NAME}`)

        return rule === undefined
            ? []
            : [
                {
                    ...row,
                    UPDATE_RULE: rule.UPDATE_RULE,
                    DELETE_RULE: rule.DELETE_RULE,
                },
            ]
    })
}

export const listForeignKeys = async (client: Client, database: string): Promise<ForeignKey[]> =>
    groupForeignKeys(await foreignKeyRows(client, database))

const singular = (name: string): string[] => {
    const candidates = [name, `${name}s`, `${name}es`]

    if (name.endsWith('y')) {
        candidates.push(`${name.slice(0, -1)}ies`)
    }

    return candidates
}

export const inferForeignKeys = (
    database: string,
    tables: Map<string, Column[]>,
    primaryKeys: Map<string, string[]>,
    declared: ForeignKey[],
): ForeignKey[] => {
    const declaredColumns = new Set(declared.map((key) => `${key.table}.${key.columns.join(',')}`))
    const tableNames = new Map([...tables.keys()].map((name) => [name.toLowerCase(), name]))
    const result: ForeignKey[] = []

    for (const [table, columns] of tables) {
        for (const column of columns) {
            const match = /^(.+)_id$/i.exec(column.name)

            if (match === null || declaredColumns.has(`${table}.${column.name}`)) {
                continue
            }

            const target = singular(match[1].toLowerCase())
                .map((candidate) => tableNames.get(candidate))
                .find((candidate) => candidate !== undefined)

            if (target === undefined || target === table) {
                continue
            }

            const primaryKey = primaryKeys.get(target) ?? []

            if (primaryKey.length !== 1) {
                continue
            }

            result.push({
                name: `inferred_${table}_${column.name}`,
                table,
                columns: [column.name],
                referencedDatabase: database,
                referencedTable: target,
                referencedColumns: primaryKey,
                onUpdate: '',
                onDelete: '',
                inferred: true,
            })
        }
    }

    return result
}

const primaryKeysOf = (indexes: Map<string, Index[]>): Map<string, string[]> => {
    const result = new Map<string, string[]>()

    for (const [table, items] of indexes) {
        const primary = items.find((index) => index.primary)

        if (primary !== undefined) {
            result.set(table, primary.columns)
        }
    }

    return result
}

export const showCreate = async (client: Client, database: string, table: TableSummary): Promise<string> => {
    const kind = table.type === 'view' ? 'VIEW' : table.type === 'sequence' ? 'SEQUENCE' : 'TABLE'
    const rows = await select<Record<string, string>>(client, `SHOW CREATE ${kind} ${qualified(database, table.name)}`)
    const row = rows[0]

    return row['Create Table'] ?? row['Create View'] ?? row['Create Sequence'] ?? Object.values(row)[1]
}

type CheckRow = {
    name: string
    expression: string
    level: string
}

const checkRows = async (client: Client, database: string, table: string): Promise<CheckRow[]> => {
    try {
        return await select<CheckRow>(client, `
            SELECT CONSTRAINT_NAME AS name, CHECK_CLAUSE AS expression, LEVEL AS level
            FROM information_schema.CHECK_CONSTRAINTS
            WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?
            ORDER BY CONSTRAINT_NAME
        `, [database, table])
    } catch {
        return await select<CheckRow>(client, `
            SELECT c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS expression, 'Table' AS level
            FROM information_schema.CHECK_CONSTRAINTS c
            JOIN information_schema.TABLE_CONSTRAINTS t ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA
                AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND t.CONSTRAINT_TYPE = 'CHECK'
            WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?
            ORDER BY c.CONSTRAINT_NAME
        `, [database, table]).catch(() => [])
    }
}

const listChecks = async (client: Client, database: string, table: string): Promise<CheckConstraint[]> =>
    (await checkRows(client, database, table))
        .filter((row) => row.level !== 'Column' || ! /^json_valid\(`[^`]+`\)$/i.test(row.expression))
        .map((row) => ({
            name: row.name,
            expression: row.expression,
        }))

export const describeTable = async (client: Client, database: string, name: string): Promise<TableStructure> => {
    const rows = await select<TableRow>(client, `${tableQuery} AND TABLE_NAME = ?`, [database, name])

    if (rows.length === 0) {
        throw new NotFoundError(`Table ${database}.${name} does not exist`)
    }

    const table = mapTable(rows[0])
    const columns = await select<ColumnRow>(client, `
        SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT,
            COLUMN_KEY, EXTRA, IS_GENERATED, GENERATION_EXPRESSION, COLLATION_NAME, CHARACTER_OCTET_LENGTH,
            COLUMN_COMMENT
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        ORDER BY ORDINAL_POSITION
    `, [database, name])
    const allIndexes = await listIndexes(client, database)
    const foreignKeys = await listForeignKeys(client, database)
    const primaryKeys = primaryKeysOf(allIndexes)
    const inferred = inferForeignKeys(database, await listColumns(client, database), primaryKeys, foreignKeys)
    const everything = [...foreignKeys, ...inferred]

    return {
        table,
        columns: columns.map(mapColumn),
        indexes: allIndexes.get(name) ?? [],
        primaryKey: primaryKeys.get(name) ?? [],
        foreignKeys: everything.filter((key) => key.table === name),
        referencedBy: everything.filter((key) => key.referencedTable === name && key.referencedDatabase === database),
        checks: await listChecks(client, database, name),
        createSql: await showCreate(client, database, table),
    }
}

export const relations = async (client: Client, database: string): Promise<Relations> => {
    const columns = await listColumns(client, database)
    const indexes = await listIndexes(client, database)
    const primaryKeys = primaryKeysOf(indexes)
    const declared = (await listForeignKeys(client, database)).filter((key) => key.referencedDatabase === database)
    const inferred = inferForeignKeys(database, columns, primaryKeys, declared)

    return {
        tables: [...columns.entries()].map(([name, items]) => ({
            name,
            columns: items.map((column) => column.name),
            primaryKey: primaryKeys.get(name) ?? [],
        })),
        foreignKeys: [...declared, ...inferred],
    }
}
