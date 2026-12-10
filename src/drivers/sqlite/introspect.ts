import { existsSync } from 'node:fs'
import { isSnapshotDatabase, writeBlockReason } from '../../access.js'
import { NotFoundError } from '../errors.js'
import type {
    CatalogEntry,
    Column,
    DatabaseSummary,
    ForeignKey,
    Index,
    Relations,
    TableStructure,
    TableSummary,
} from '../types.js'
import { all, fileSize, type Connection, type SqliteClient } from './client.js'
import { quote } from './sql.js'

type SchemaRow = {
    name: string
    type: 'table' | 'view'
    sql: string | null
}

type ColumnRow = {
    cid: number
    name: string
    type: string
    notnull: number
    dflt_value: string | null
    pk: number
    hidden: number
}

type IndexRow = {
    name: string
    unique: number
    origin: string
}

type KeyRow = {
    id: number
    seq: number
    table: string
    from: string
    to: string | null
    on_update: string
    on_delete: string
}

const typeAliases: Record<string, string> = {
    bool: 'boolean',
    nvarchar: 'varchar',
    nchar: 'char',
    character: 'char',
    'varying character': 'varchar',
    'native character': 'char',
    clob: 'text',
    double: 'double',
    'double precision': 'double',
    '': 'blob',
}

const dataTypeOf = (declared: string): string => {
    const base = declared.toLowerCase().replace(/\(.*$/, '').replace(/\s+unsigned$/, '').trim()

    return typeAliases[base] ?? base
}

const lengthOf = (declared: string): number | null => {
    const match = /\(\s*(\d+)\s*\)/.exec(declared)

    return match === null ? null : Number(match[1])
}

export const schemaObjects = (connection: Connection): SchemaRow[] => all<SchemaRow>(connection, `
    SELECT name, type, sql FROM sqlite_schema
    WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
    ORDER BY name
`)

const tableSizes = (connection: Connection): Map<string, number> => {
    try {
        return new Map(all<{
            name: string
            size: number
        }>(connection, 'SELECT name, SUM(pgsize) AS size FROM dbstat GROUP BY name')
            .map((row) => [row.name, Number(row.size)]))
    } catch {
        return new Map()
    }
}

const sequences = (connection: Connection): Map<string, number> => {
    try {
        return new Map(all<{
            name: string
            seq: number
        }>(connection, 'SELECT name, seq FROM sqlite_sequence').map((row) => [row.name, Number(row.seq) + 1]))
    } catch {
        return new Map()
    }
}

const indexSizes = (connection: Connection, sizes: Map<string, number>, table: string): number =>
    all<IndexRow>(connection, `PRAGMA index_list(${quote(table)})`)
        .reduce((total, index) => total + (sizes.get(index.name) ?? 0), 0)

export const countTable = (connection: Connection, table: string): number => Number(all<{
    total: number
}>(connection, `SELECT count(*) AS total FROM ${quote(table)}`)[0].total)

export const databaseExists = (client: SqliteClient, database: string): boolean => {
    try {
        return existsSync(client.fileOf(database))
    } catch {
        return false
    }
}

const readHeader = (client: SqliteClient, name: string): {
    tables: number
    encoding: string
} => {
    try {
        const connection = client.read(name)

        return {
            tables: schemaObjects(connection).length,
            encoding: String(connection.pragma('encoding', {
                simple: true,
            })),
        }
    } catch {
        return {
            tables: 0,
            encoding: 'unreadable',
        }
    }
}

export const listDatabases = (client: SqliteClient): DatabaseSummary[] => [...client.files().entries()]
    .map(([name, path]) => {
        const reason = writeBlockReason(client.config, name)
        const { tables, encoding } = readHeader(client, name)

        return {
            name,
            tables,
            sizeBytes: fileSize(path),
            estimatedRows: 0,
            charset: encoding,
            collation: '',
            writable: reason === null,
            writeBlockReason: reason,
            system: false,
        }
    })

export const listTables = (client: SqliteClient, database: string): TableSummary[] => {
    const connection = client.read(database)
    const sizes = tableSizes(connection)
    const next = sequences(connection)

    return schemaObjects(connection).map((row) => ({
        name: row.name,
        schema: null,
        type: row.type,
        engine: null,
        collation: null,
        estimatedRows: row.type === 'table' ? countTable(connection, row.name) : 0,
        sizeBytes: row.type === 'table' ? (sizes.get(row.name) ?? 0) + indexSizes(connection, sizes, row.name) : 0,
        autoIncrement: next.get(row.name) ?? null,
        comment: '',
    }))
}

const columnRows = (connection: Connection, table: string): ColumnRow[] =>
    all<ColumnRow>(connection, `PRAGMA table_xinfo(${quote(table)})`).filter((row) => row.hidden !== 1)

const primaryKeyOf = (rows: ColumnRow[]): string[] => rows.filter((row) => row.pk > 0)
    .sort((a, b) => a.pk - b.pk).map((row) => row.name)

const isRowidAlias = (rows: ColumnRow[], row: ColumnRow): boolean => row.pk > 0
    && primaryKeyOf(rows).length === 1 && row.type.toLowerCase() === 'integer'

const escapedName = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const closingParenthesis = (sql: string, from: number): number => {
    let depth = 0

    for (let index = from; index < sql.length; index++) {
        if (sql[index] === '(') {
            depth++
        } else if (sql[index] === ')') {
            depth--
        }

        if (depth === 0) {
            return index
        }
    }

    return -1
}

const generationOf = (createSql: string, name: string): {
    expression?: string
} => {
    const escaped = escapedName(name)
    const start = new RegExp(`[(,]\\s*(?:"${escaped.replaceAll('"', '""')}"|\`${escaped}\`|\\[${escaped}\\]`
        + `|${escaped}(?=\\s))`, 'i').exec(createSql)

    if (start === null) {
        return {}
    }

    let index = start.index + start[0].length

    while (index < createSql.length && createSql[index] !== ',' && createSql[index] !== ')') {
        const generated = /^AS\s*\(/i.exec(createSql.slice(index, index + 40))

        if (generated !== null && /\s/.test(createSql[index - 1])) {
            const open = index + generated[0].length - 1
            const close = closingParenthesis(createSql, open)

            return close < 0 ? {} : {
                expression: createSql.slice(open + 1, close).trim(),
            }
        }

        index = createSql[index] === '(' ? closingParenthesis(createSql, index) + 1 : index + 1

        if (index === 0) {
            return {}
        }
    }

    return {}
}

const mapColumns = (rows: ColumnRow[], keys: Map<string, string>, createSql: string): Column[] => rows
    .map((row, index) => ({
        name: row.name,
        position: index + 1,
        dataType: dataTypeOf(row.type),
        columnType: row.type === '' ? 'ANY' : row.type,
        nullable: row.notnull === 0 && row.pk === 0,
        defaultValue: row.dflt_value,
        key: keys.get(row.name) ?? '',
        extra: isRowidAlias(rows, row)
            ? /\bautoincrement\b/i.test(createSql) ? 'auto_increment' : 'auto_increment rowid'
            : row.hidden === 2 ? 'VIRTUAL GENERATED' : row.hidden === 3 ? 'STORED GENERATED' : '',
        generated: row.hidden === 2 || row.hidden === 3,
        ...row.hidden > 1 ? generationOf(createSql, row.name) : {},
        collation: null,
        octetLength: lengthOf(row.type),
        comment: '',
    }))

export const listColumns = (client: SqliteClient, database: string): Map<string, Column[]> => {
    const connection = client.read(database)

    return new Map(schemaObjects(connection).map((table) => {
        const rows = columnRows(connection, table.name)

        return [table.name, mapColumns(rows, keysOf(indexesOf(connection, table.name, rows)), table.sql ?? '')]
    }))
}

const indexesOf = (connection: Connection, table: string, rows: ColumnRow[]): Index[] => {
    const indexes: Index[] = []
    const primaryKey = primaryKeyOf(rows)
    const listed = all<IndexRow>(connection, `PRAGMA index_list(${quote(table)})`)

    if (primaryKey.length > 0 && ! listed.some((index) => index.origin === 'pk')) {
        indexes.push({
            name: 'PRIMARY',
            primary: true,
            unique: true,
            type: 'ROWID',
            columns: primaryKey,
            subParts: primaryKey.map(() => null),
            cardinality: null,
        })
    }

    for (const index of listed) {
        const columns = all<{
            name: string | null
        }>(connection, `PRAGMA index_info(${quote(index.name)})`).map((column) => column.name ?? '(expression)')
        indexes.push({
            name: index.origin === 'pk' ? 'PRIMARY' : index.name,
            primary: index.origin === 'pk',
            unique: index.unique === 1,
            type: 'BTREE',
            columns,
            subParts: columns.map(() => null),
            cardinality: null,
        })
    }

    return indexes.sort((a, b) => Number(b.primary) - Number(a.primary))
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

const foreignKeysOf = (connection: Connection, database: string, table: string): ForeignKey[] => {
    const groups = new Map<number, KeyRow[]>()

    for (const row of all<KeyRow>(connection, `PRAGMA foreign_key_list(${quote(table)})`)) {
        groups.set(row.id, [...groups.get(row.id) ?? [], row])
    }

    return [...groups.entries()].map(([id, rows]) => {
        const sorted = rows.sort((a, b) => a.seq - b.seq)
        const referenced = sorted[0].table
        const target = sorted.some((row) => row.to === null)
            ? primaryKeyOf(columnRows(connection, referenced))
            : sorted.map((row) => row.to ?? '')

        return {
            name: `${table}_fk_${id}`,
            table,
            columns: sorted.map((row) => row.from),
            referencedDatabase: database,
            referencedTable: referenced,
            referencedColumns: target,
            onUpdate: sorted[0].on_update,
            onDelete: sorted[0].on_delete,
            inferred: false,
        }
    })
}

export const listForeignKeys = (client: SqliteClient, database: string): ForeignKey[] => {
    const connection = client.read(database)

    return schemaObjects(connection).filter((table) => table.type === 'table')
        .flatMap((table) => foreignKeysOf(connection, database, table.name))
}

export const describeTable = (client: SqliteClient, database: string, table: string): TableStructure => {
    const connection = client.read(database)
    const object = schemaObjects(connection).find((row) => row.name === table)

    if (object === undefined) {
        throw new NotFoundError(`Table ${database}.${table} does not exist`)
    }

    const summary = listTables(client, database).find((row) => row.name === table) as TableSummary
    const rows = columnRows(connection, table)
    const indexes = object.type === 'table' ? indexesOf(connection, table, rows) : []
    const indexSql = all<{
        sql: string
    }>(connection, 'SELECT sql FROM sqlite_schema WHERE type = \'index\' AND tbl_name = ? AND sql IS NOT NULL',
        [table]).map((row) => `${row.sql};`)

    return {
        table: summary,
        columns: mapColumns(rows, keysOf(indexes), object.sql ?? ''),
        indexes,
        primaryKey: object.type === 'table' ? primaryKeyOf(rows) : [],
        foreignKeys: object.type === 'table' ? foreignKeysOf(connection, database, table) : [],
        referencedBy: listForeignKeys(client, database).filter((key) => key.referencedTable === table),
        checks: [],
        createSql: [`${object.sql ?? ''};`, ...indexSql].join('\n'),
    }
}

export const relations = (client: SqliteClient, database: string): Relations => {
    const connection = client.read(database)

    return {
        tables: schemaObjects(connection).map((table) => {
            const rows = columnRows(connection, table.name)

            return {
                name: table.name,
                columns: rows.map((row) => row.name),
                primaryKey: table.type === 'table' ? primaryKeyOf(rows) : [],
            }
        }),
        foreignKeys: listForeignKeys(client, database),
    }
}

export const catalog = (client: SqliteClient): CatalogEntry[] => [...client.files().keys()]
    .filter((database) => ! isSnapshotDatabase(database))
    .flatMap((database) => {
        try {
            return listTables(client, database).map((table) => ({
                database,
                table: table.name,
                type: table.type === 'view' ? 'view' as const : 'table' as const,
                rows: table.estimatedRows,
            }))
        } catch {
            return []
        }
    })
