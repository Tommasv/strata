import { isSnapshotDatabase, isSystemDatabase, writeBlockReason } from '../../access.js'
import { NotFoundError } from '../errors.js'
import { eachDatabase, inferForeignKeys } from '../mariadb/introspect.js'
import type {
    CheckConstraint,
    CatalogEntry,
    Column,
    DatabaseSummary,
    ForeignKey,
    Index,
    Relations,
    TableStructure,
    TableSummary,
} from '../types.js'
import { select, type PgClient } from './client.js'
import { defaultSchema, displayName, qualify, quote, userSchemas, type TableName } from './sql.js'

type TableRow = {
    schema: string
    name: string
    kind: string
    estimated_rows: number
    size_bytes: string | null
    comment: string | null
}

type ColumnRow = {
    schema: string
    table: string
    name: string
    position: number
    type_name: string
    type_type: string
    element_type: string | null
    column_type: string
    nullable: boolean
    default_value: string | null
    identity: string
    generated: string
    collation: string | null
    type_modifier: number
    comment: string | null
    enum_values: string[] | null
}

type IndexRow = {
    schema: string
    table: string
    name: string
    is_primary: boolean
    is_unique: boolean
    method: string
    columns: string[]
    first_column: string | null
}

type ForeignKeyRow = {
    name: string
    schema: string
    table: string
    referenced_schema: string
    referenced_table: string
    columns: string[]
    referenced_columns: string[]
    on_update: string
    on_delete: string
}

const relationKinds = '\'r\', \'p\', \'v\', \'m\', \'f\''

const ruleNames: Record<string, string> = {
    a: 'NO ACTION',
    r: 'RESTRICT',
    c: 'CASCADE',
    n: 'SET NULL',
    d: 'SET DEFAULT',
}

const dataTypes: Record<string, string> = {
    int2: 'smallint',
    int4: 'int',
    int8: 'bigint',
    numeric: 'decimal',
    float4: 'float',
    float8: 'double',
    bpchar: 'char',
    varchar: 'varchar',
    text: 'text',
    citext: 'text',
    name: 'varchar',
    bool: 'boolean',
    date: 'date',
    time: 'time',
    timetz: 'time',
    timestamp: 'timestamp',
    timestamptz: 'timestamp',
    interval: 'interval',
    json: 'json',
    jsonb: 'json',
    bytea: 'blob',
    uuid: 'uuid',
    money: 'decimal',
}

export const mapDataType = (typeName: string, typeType: string): string => {
    if (typeName.startsWith('_')) {
        return 'array'
    }

    if (typeType === 'e') {
        return 'enum'
    }

    return dataTypes[typeName] ?? typeName
}

const octetLength = (row: ColumnRow): number | null => {
    if ((row.type_name === 'varchar' || row.type_name === 'bpchar') && row.type_modifier > 4) {
        return (row.type_modifier - 4) * 4
    }

    return row.type_name === 'text' ? 1073741823 : null
}

export const listDatabases = async (client: PgClient): Promise<DatabaseSummary[]> => {
    const databases = (await select<{
        name: string
        charset: string
        collation: string | null
        size_bytes: string | null
    }>(client.pool(client.config.database), `
        SELECT d.datname AS name, pg_encoding_to_char(d.encoding) AS charset, d.datcollate AS collation,
            CASE WHEN has_database_privilege(d.oid, 'CONNECT') THEN pg_database_size(d.oid) END AS size_bytes
        FROM pg_database d
        WHERE d.datallowconn
        ORDER BY d.datname
    `)).filter((database) => ! isSnapshotDatabase(database.name))
    const totals = new Map((await eachDatabase(databases.map((database) => database.name), async (database) => {
        try {
            return await select<{
                name: string
                tables: string
                estimated_rows: string | null
            }>(client.pool(database), `
                SELECT $1::text AS name, count(*) AS tables, sum(greatest(c.reltuples, 0)) AS estimated_rows
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN (${relationKinds}) AND ${userSchemas('n.nspname')}
            `, [database])
        } catch {
            return []
        }
    })).map((row) => [row.name, row]))

    return databases.map((database) => {
        const reason = writeBlockReason(client.config, database.name)

        return {
            name: database.name,
            tables: Number(totals.get(database.name)?.tables ?? 0),
            sizeBytes: Number(database.size_bytes ?? 0),
            estimatedRows: Math.round(Number(totals.get(database.name)?.estimated_rows ?? 0)),
            charset: database.charset,
            collation: database.collation ?? '',
            writable: reason === null,
            writeBlockReason: reason,
            system: isSystemDatabase(database.name, 'postgres'),
        }
    })
}

export const databaseExists = async (client: PgClient, database: string): Promise<boolean> => (await select(
    client.pool(client.config.database),
    'SELECT 1 FROM pg_database WHERE datname = $1 AND datallowconn',
    [database],
)).length === 1

const tableQuery = `
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
        greatest(c.reltuples, 0)::float8 AS estimated_rows,
        CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_total_relation_size(c.oid) END AS size_bytes,
        obj_description(c.oid, 'pg_class') AS comment
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN (${relationKinds}) AND ${userSchemas('n.nspname')}
`

const mapTable = (row: TableRow): TableSummary => ({
    name: displayName(row.schema, row.name),
    schema: row.schema,
    type: row.kind === 'v' || row.kind === 'm' ? 'view' : 'table',
    engine: null,
    collation: null,
    estimatedRows: Math.round(Number(row.estimated_rows)),
    sizeBytes: Number(row.size_bytes ?? 0),
    autoIncrement: null,
    comment: row.comment ?? '',
})

export const listTables = async (client: PgClient, database: string): Promise<TableSummary[]> =>
    (await select<TableRow>(client.pool(database), `${tableQuery}
        ORDER BY n.nspname <> '${defaultSchema}', n.nspname, c.relname`)).map(mapTable)

export const resolveTable = async (client: PgClient, database: string, name: string): Promise<TableName> => {
    const rows = await select<TableName>(client.pool(database), `
        SELECT n.nspname AS schema, c.relname AS table
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN (${relationKinds}) AND ${userSchemas('n.nspname')}
            AND ((n.nspname = $2 AND c.relname = $1) OR n.nspname || '.' || c.relname = $1)
        ORDER BY n.nspname = $2 DESC
        LIMIT 1
    `, [name, defaultSchema])

    if (rows.length === 0) {
        throw new NotFoundError(`Table ${database}.${name} does not exist`)
    }

    return rows[0]
}

const columnQuery = `
    SELECT n.nspname AS schema, c.relname AS table, a.attname AS name, a.attnum AS position,
        t.typname AS type_name, t.typtype AS type_type, format_type(a.atttypid, a.atttypmod) AS column_type,
        NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default_value,
        a.attidentity AS identity, a.attgenerated AS generated, a.atttypmod AS type_modifier,
        CASE WHEN a.attcollation <> 0 AND co.collname <> 'default' THEN co.collname END AS collation,
        col_description(c.oid, a.attnum) AS comment,
        CASE WHEN t.typtype = 'e' THEN ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid
            ORDER BY e.enumsortorder) END AS enum_values
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN (${relationKinds}) AND ${userSchemas('n.nspname')}
`

const generatedKinds: Record<string, string> = {
    s: 'STORED GENERATED',
    v: 'VIRTUAL GENERATED',
}

const mapColumn = (row: ColumnRow, keys: Map<string, string>): Column => ({
    name: row.name,
    position: row.position,
    dataType: mapDataType(row.type_name, row.type_type),
    columnType: row.column_type,
    nullable: row.nullable,
    defaultValue: row.identity === '' && row.generated === '' ? row.default_value : null,
    key: keys.get(row.name) ?? '',
    extra: row.identity === 'a'
        ? 'identity always'
        : row.identity === 'd' ? 'identity' : generatedKinds[row.generated] ?? '',
    generated: row.generated !== '' || row.identity === 'a',
    ...row.generated !== '' && row.default_value !== null ? {
        expression: row.default_value,
    } : {},
    collation: row.collation,
    octetLength: octetLength(row),
    comment: row.comment ?? '',
    ...row.enum_values === null ? {} : {
        options: row.enum_values,
    },
})

const indexQuery = `
    SELECT n.nspname AS schema, t.relname AS table, i.relname AS name, x.indisprimary AS is_primary,
        x.indisunique AS is_unique, upper(am.amname) AS method,
        ARRAY(
            SELECT pg_get_indexdef(x.indexrelid, k, true) FROM generate_series(1, x.indnkeyatts) AS k ORDER BY k
        )::text[] AS columns,
        (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attnum = x.indkey[0]) AS first_column
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_am am ON am.oid = i.relam
    WHERE ${userSchemas('n.nspname')}
`

const distinctQuery = `
    SELECT s.schemaname AS schema, s.tablename AS table, s.attname AS column,
        CASE WHEN s.n_distinct >= 0 THEN s.n_distinct ELSE -s.n_distinct * greatest(c.reltuples, 0) END AS distinct
    FROM pg_stats s
    JOIN pg_namespace n ON n.nspname = s.schemaname
    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = s.tablename
    WHERE ${userSchemas('s.schemaname')}
`

const groupBy = <T>(rows: T[], key: (row: T) => string): Map<string, T[]> => {
    const result = new Map<string, T[]>()

    for (const row of rows) {
        const name = key(row)
        result.set(name, [...result.get(name) ?? [], row])
    }

    return result
}

export const listIndexes = async (client: PgClient, database: string, only: TableName | null = null):
    Promise<Map<string, Index[]>> => {
    const filter = only === null ? '' : ' AND n.nspname = $1 AND t.relname = $2'
    const values = only === null ? [] : [only.schema, only.table]
    const rows = await select<IndexRow>(client.pool(database),
        `${indexQuery}${filter} ORDER BY n.nspname, t.relname, x.indisprimary DESC, i.relname`, values)
    const statistics = await select<{
        schema: string
        table: string
        column: string
        distinct: number
    }>(client.pool(database), `${distinctQuery}${only === null ? '' : ' AND s.schemaname = $1 AND s.tablename = $2'}`,
        values)
    const distinct = new Map(statistics.map((row) => [`${row.schema}.${row.table}.${row.column}`, row.distinct]))
    const grouped = groupBy(rows, (row) => displayName(row.schema, row.table))

    return new Map([...grouped.entries()].map(([table, items]) => [table, items.map((row) => {
        const estimate = row.columns.length === 1 && row.first_column !== null
            ? distinct.get(`${row.schema}.${row.table}.${row.first_column}`)
            : undefined

        return {
            name: row.name,
            primary: row.is_primary,
            unique: row.is_unique,
            type: row.method,
            columns: row.columns,
            subParts: row.columns.map(() => null),
            cardinality: row.is_unique && row.columns.length === 1
                ? null
                : estimate === undefined ? null : Math.round(Number(estimate)),
        }
    })]))
}

const keysOf = (indexes: Index[]): Map<string, string> => {
    const keys = new Map<string, string>()

    for (const index of indexes) {
        const first = index.columns[0]

        if (index.primary) {
            index.columns.forEach((column) => keys.set(column, 'PRI'))
        } else if (first !== undefined && ! keys.has(first)) {
            keys.set(first, index.unique && index.columns.length === 1 ? 'UNI' : 'MUL')
        }
    }

    return keys
}

export const listColumns = async (client: PgClient, database: string, only: TableName | null = null):
    Promise<Map<string, Column[]>> => {
    const filter = only === null ? '' : ' AND n.nspname = $1 AND c.relname = $2'
    const rows = await select<ColumnRow>(client.pool(database),
        `${columnQuery}${filter} ORDER BY n.nspname, c.relname, a.attnum`,
        only === null ? [] : [only.schema, only.table])
    const indexes = await listIndexes(client, database, only)
    const grouped = groupBy(rows, (row) => displayName(row.schema, row.table))

    return new Map([...grouped.entries()].map(([table, items]) => {
        const keys = keysOf(indexes.get(table) ?? [])

        return [table, items.map((row) => mapColumn(row, keys))]
    }))
}

const foreignKeyQuery = `
    SELECT con.conname AS name, n.nspname AS schema, c.relname AS table,
        rn.nspname AS referenced_schema, rc.relname AS referenced_table,
        ARRAY(
            SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, position)
            JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.position
        )::text[] AS columns,
        ARRAY(
            SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, position)
            JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.position
        )::text[] AS referenced_columns,
        con.confupdtype AS on_update, con.confdeltype AS on_delete
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class rc ON rc.oid = con.confrelid
    JOIN pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE con.contype = 'f' AND ${userSchemas('n.nspname')}
    ORDER BY n.nspname, c.relname, con.conname
`

export const listForeignKeys = async (client: PgClient, database: string): Promise<ForeignKey[]> =>
    (await select<ForeignKeyRow>(client.pool(database), foreignKeyQuery)).map((row) => ({
        name: row.name,
        table: displayName(row.schema, row.table),
        columns: row.columns,
        referencedDatabase: database,
        referencedTable: displayName(row.referenced_schema, row.referenced_table),
        referencedColumns: row.referenced_columns,
        onUpdate: ruleNames[row.on_update] ?? row.on_update,
        onDelete: ruleNames[row.on_delete] ?? row.on_delete,
        inferred: false,
    }))

const schemaOf = (name: string, schemas: Set<string>): {
    schema: string
    table: string
} => {
    const dot = name.indexOf('.')

    return dot > 0 && schemas.has(name.slice(0, dot))
        ? {
            schema: name.slice(0, dot),
            table: name.slice(dot + 1),
        }
        : {
            schema: defaultSchema,
            table: name,
        }
}

const primaryKeysOf = (indexes: Map<string, Index[]>): Map<string, string[]> => new Map([...indexes.entries()]
    .flatMap(([table, items]) => {
        const primary = items.find((index) => index.primary)

        return primary === undefined ? [] : [[table, primary.columns] as [string, string[]]]
    }))

export const inferPerSchema = (
    database: string,
    tables: Map<string, Column[]>,
    primaryKeys: Map<string, string[]>,
    declared: ForeignKey[],
    schemas: Set<string>,
): ForeignKey[] => {
    const bySchema = groupBy([...tables.entries()], ([name]) => schemaOf(name, schemas).schema)

    return [...bySchema.entries()].flatMap(([schema, entries]) => {
        const local = (name: string) => schemaOf(name, schemas).table
        const qualified = (name: string) => displayName(schema, name)

        return inferForeignKeys(
            database,
            new Map(entries.map(([name, columns]) => [local(name), columns])),
            new Map(entries.flatMap(([name]) => primaryKeys.has(name)
                ? [[local(name), primaryKeys.get(name) as string[]] as [string, string[]]]
                : [])),
            declared.filter((key) => schemaOf(key.table, schemas).schema === schema)
                .map((key) => ({
                    ...key,
                    table: local(key.table),
                })),
        ).map((key) => ({
            ...key,
            name: `inferred_${displayName(schema, key.table).replace('.', '_')}_${key.columns[0]}`,
            table: qualified(key.table),
            referencedTable: qualified(key.referencedTable),
        }))
    })
}

const listSchemas = async (client: PgClient, database: string): Promise<Set<string>> => new Set((await select<{
    name: string
}>(client.pool(database), `SELECT nspname AS name FROM pg_namespace n WHERE ${userSchemas('n.nspname')}`))
    .map((row) => row.name))

const showCreate = async (client: PgClient, database: string, name: TableName, kind: string, columns: Column[]):
    Promise<string> => {
    const pool = client.pool(database)

    if (kind === 'v' || kind === 'm') {
        const [view] = await select<{
            definition: string
        }>(pool, 'SELECT pg_get_viewdef(to_regclass($1), true) AS definition', [qualify(name)])

        return `CREATE ${kind === 'm' ? 'MATERIALIZED ' : ''}VIEW ${qualify(name)} AS\n${view.definition}`
    }

    const constraints = await select<{
        name: string
        definition: string
    }>(pool, `
        SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition
        FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype IN ('p', 'u', 'f', 'c', 'x')
        ORDER BY contype = 'p' DESC, contype, conname
    `, [qualify(name)])
    const indexes = await select<{
        definition: string
    }>(pool, `
        SELECT pg_get_indexdef(x.indexrelid) AS definition
        FROM pg_index x
        WHERE x.indrelid = to_regclass($1)
            AND NOT EXISTS (
                SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.contype IN ('p', 'u', 'x')
            )
        ORDER BY 1
    `, [qualify(name)])
    const lines = [
        ...columns.map((column) => [
            `    ${quote(column.name)} ${column.columnType}`,
            column.extra === 'identity always' ? ' GENERATED ALWAYS AS IDENTITY' : '',
            column.extra === 'identity' ? ' GENERATED BY DEFAULT AS IDENTITY' : '',
            column.defaultValue === null ? '' : ` DEFAULT ${column.defaultValue}`,
            column.nullable ? '' : ' NOT NULL',
        ].join('')),
        ...constraints.map((constraint) => `    CONSTRAINT ${quote(constraint.name)} ${constraint.definition}`),
    ]

    return [
        `CREATE TABLE ${qualify(name)} (\n${lines.join(',\n')}\n);`,
        ...indexes.map((index) => `${index.definition};`),
    ].join('\n')
}

const listChecks = async (client: PgClient, database: string, name: TableName): Promise<CheckConstraint[]> =>
    (await select<CheckConstraint>(client.pool(database), `
        SELECT c.conname AS name, pg_get_constraintdef(c.oid, true) AS expression
        FROM pg_constraint c
        WHERE c.contype = 'c' AND c.conrelid = (quote_ident($1) || '.' || quote_ident($2))::regclass
        ORDER BY c.conname
    `, [name.schema, name.table])).map((row) => ({
        name: row.name,
        expression: row.expression.replace(/^CHECK \((.*)\)( NO INHERIT)?( NOT VALID)?$/s, '$1'),
    }))

export const describeTable = async (client: PgClient, database: string, name: string): Promise<TableStructure> => {
    const resolved = await resolveTable(client, database, name)
    const [row] = await select<TableRow>(client.pool(database), `${tableQuery} AND n.nspname = $1 AND c.relname = $2`,
        [resolved.schema, resolved.table])
    const table = mapTable(row)
    const all = await relationData(client, database)
    const columns = all.columns.get(table.name) ?? []
    const everything = [...all.declared, ...all.inferred]

    return {
        table,
        columns,
        indexes: all.indexes.get(table.name) ?? [],
        primaryKey: all.primaryKeys.get(table.name) ?? [],
        foreignKeys: everything.filter((key) => key.table === table.name),
        referencedBy: everything.filter((key) => key.referencedTable === table.name),
        checks: await listChecks(client, database, resolved),
        createSql: await showCreate(client, database, resolved, row.kind, columns),
    }
}

const relationData = async (client: PgClient, database: string) => {
    const [columns, indexes, declared, schemas] = await Promise.all([
        listColumns(client, database),
        listIndexes(client, database),
        listForeignKeys(client, database),
        listSchemas(client, database),
    ])
    const primaryKeys = primaryKeysOf(indexes)

    return {
        columns,
        indexes,
        primaryKeys,
        declared,
        inferred: inferPerSchema(database, columns, primaryKeys, declared, schemas),
    }
}

export const relations = async (client: PgClient, database: string): Promise<Relations> => {
    const data = await relationData(client, database)

    return {
        tables: [...data.columns.entries()].map(([name, items]) => ({
            name,
            columns: items.map((column) => column.name),
            primaryKey: data.primaryKeys.get(name) ?? [],
        })),
        foreignKeys: [...data.declared, ...data.inferred],
    }
}

export const catalog = async (client: PgClient): Promise<CatalogEntry[]> => {
    const names = (await select<{
        name: string
    }>(client.pool(client.config.database), `
        SELECT datname AS name FROM pg_database
        WHERE datallowconn AND has_database_privilege(oid, 'CONNECT') ORDER BY datname
    `)).map((row) => row.name).filter((name) => ! isSystemDatabase(name, 'postgres') && ! isSnapshotDatabase(name))

    return eachDatabase(names, async (database) => {
        try {
            return (await listTables(client, database)).map((table) => ({
                database,
                table: table.name,
                type: table.type === 'view' ? 'view' as const : 'table' as const,
                rows: table.estimatedRows,
            }))
        } catch {
            return []
        }
    })
}
