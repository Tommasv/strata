import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertWritable, isSnapshotDatabase } from '../../access.js'
import type { TriedIndex } from '../engine.js'
import { DatabaseExistsError, InvalidRequestError, NotFoundError } from '../errors.js'
import type {
    AlterPlan,
    AlterRequest,
    ColumnSpec,
    CreateTableRequest,
    ForeignKey,
    TableAction,
    TablePlan,
    TableStructure,
} from '../types.js'
import { checkedExpression } from '../expression.js'
import { all, namePattern, removeFile, type SqliteClient } from './client.js'
import { assertSameDatabase, copiedColumns, copyTarget } from '../copyTable.js'
import { checkCreateTable } from '../createTable.js'
import { databaseExists, listForeignKeys, listTables } from './introspect.js'
import { literal, quote } from './sql.js'

const typePattern = /^[a-z_][a-z0-9_]*(?: [a-z_][a-z0-9_]*)*(?:\(\s*\d+\s*(?:,\s*-?\d+\s*)?\))?$/i

const expressionDefaults = /^(?:current_timestamp|current_date|current_time|true|false|null)$/i

const referentialActions = new Set(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT'])

const identifier = (name: string, what: string): string => {
    if (! /^[^\0]{1,64}$/.test(name)) {
        throw new InvalidRequestError(`Invalid ${what} name`)
    }

    return quote(name)
}

export const createDatabase = (client: SqliteClient, name: string): void => {
    if (! namePattern.test(name)) {
        throw new InvalidRequestError('Use 1–63 letters, digits, underscores or dashes for the database name')
    }

    if (isSnapshotDatabase(name)) {
        throw new InvalidRequestError(`${name} is a reserved name`)
    }

    assertWritable(client.config, name)

    if (databaseExists(client, name)) {
        throw new DatabaseExistsError(`Database ${name} already exists`)
    }

    writeFileSync(join(client.directory, `${name}.sqlite`), '', {
        flag: 'wx',
    })
    client.open(name).pragma('journal_mode = WAL')
}

export const dropDatabaseSql = (database: string): string => `-- delete the file of ${database} and its -wal and -shm`

export const dropDatabase = (client: SqliteClient, database: string): string => {
    if (isSnapshotDatabase(database)) {
        throw new InvalidRequestError(`${database} cannot be deleted here`)
    }

    assertWritable(client.config, database)

    if (! databaseExists(client, database)) {
        throw new NotFoundError(`Database ${database} does not exist`)
    }

    const path = client.fileOf(database)
    client.release(database)
    removeFile(path)

    return dropDatabaseSql(database)
}

export const planTables = (
    client: SqliteClient,
    database: string,
    names: string[],
    action: TableAction,
    ignoreForeignKeys: boolean,
): TablePlan => {
    if (action !== 'drop' && action !== 'truncate') {
        throw new InvalidRequestError('action must be drop or truncate')
    }

    const wanted = [...new Set(names)]

    if (wanted.length === 0) {
        throw new InvalidRequestError('Select at least one table')
    }

    const known = new Map(listTables(client, database).map((table) => [table.name, table]))
    const missing = wanted.filter((name) => ! known.has(name))

    if (missing.length > 0) {
        throw new NotFoundError(`Unknown table ${missing.join(', ')}`)
    }

    const views = wanted.filter((name) => known.get(name)?.type === 'view')

    if (action === 'truncate' && views.length > 0) {
        throw new InvalidRequestError(`Views cannot be emptied: ${views.join(', ')}`)
    }

    const statements = wanted.map((name) => action === 'truncate'
        ? `DELETE FROM ${quote(name)}`
        : `DROP ${known.get(name)?.type === 'view' ? 'VIEW' : 'TABLE'} ${quote(name)}`)
    const sequence = all(client.read(database), 'SELECT 1 FROM sqlite_schema WHERE name = \'sqlite_sequence\'')
        .length > 0
    const reset = action === 'truncate' && sequence
        ? [`DELETE FROM sqlite_sequence WHERE name IN (${wanted.map(literal).join(', ')})`]
        : []
    const cascaded = ignoreForeignKeys
        ? []
        : listForeignKeys(client, database)
            .filter((key) => wanted.includes(key.referencedTable) && ! wanted.includes(key.table))
            .map((key) => key.table)

    if (cascaded.length > 0) {
        throw new InvalidRequestError(`${[...new Set(cascaded)].join(', ')} still reference the selected tables; `
            + 'select them too or ignore foreign keys')
    }

    return {
        statements: [
            ...ignoreForeignKeys ? ['PRAGMA foreign_keys = OFF'] : [],
            ...statements,
            ...reset,
            ...ignoreForeignKeys ? ['PRAGMA foreign_keys = ON'] : [],
        ],
        tables: wanted,
        cascaded: [],
    }
}

export const runStatements = (client: SqliteClient, database: string, statements: string[]): void => {
    const connection = client.open(database)
    const pragma = (pattern: RegExp) => statements.some((statement) => pattern.test(statement))
    const body = statements.filter((statement) => ! /^pragma\b/i.test(statement))

    if (pragma(/^pragma foreign_keys = off$/i)) {
        connection.pragma('foreign_keys = OFF')
    }

    if (pragma(/^pragma legacy_alter_table = on$/i)) {
        connection.pragma('legacy_alter_table = ON')
    }

    try {
        connection.transaction(() => {
            for (const statement of body) {
                connection.exec(statement)
            }

            if (pragma(/^pragma foreign_key_check$/i)) {
                const broken = all(connection, 'PRAGMA foreign_key_check')

                if (broken.length > 0) {
                    throw new InvalidRequestError(`${broken.length} rows would break a foreign key; nothing was `
                        + 'changed')
                }
            }
        })()
    } finally {
        connection.pragma('legacy_alter_table = OFF')
        connection.pragma('foreign_keys = ON')
    }
}

const plan = (statements: string[], destructive = false): AlterPlan => ({
    sql: statements.map((statement) => `${statement};`).join('\n'),
    statements,
    destructive,
})

const columnType = (spec: ColumnSpec): string => {
    const type = spec.type.trim().replace(/\s+/g, ' ')

    if (type !== '' && ! typePattern.test(type)) {
        throw new InvalidRequestError(`Unsupported column type ${type}`)
    }

    return type
}

const defaultSql = (spec: ColumnSpec): string | null => {
    if (spec.defaultKind === 'none') {
        return null
    }

    if (spec.defaultKind === 'null') {
        return 'NULL'
    }

    if (spec.defaultKind === 'value') {
        return /^-?\d+(\.\d+)?$/.test(spec.defaultValue) ? spec.defaultValue : literal(spec.defaultValue)
    }

    const expression = spec.defaultValue.trim()

    if (! expressionDefaults.test(expression)) {
        throw new InvalidRequestError('Default expression must be CURRENT_TIMESTAMP, CURRENT_DATE, CURRENT_TIME, '
            + 'TRUE or FALSE')
    }

    return expression.toUpperCase()
}

const columnDefinition = (spec: ColumnSpec, primaryKey: boolean): string => {
    if (spec.generated) {
        return [
            identifier(spec.name, 'column'),
            columnType(spec),
            `GENERATED ALWAYS AS (${checkedExpression(spec.generated.expression, 'generation expression')})`,
            spec.generated.stored ? 'STORED' : 'VIRTUAL',
        ].join(' ')
    }

    const fallback = defaultSql(spec)

    return [
        identifier(spec.name, 'column'),
        columnType(spec),
        primaryKey && spec.autoIncrement ? 'PRIMARY KEY AUTOINCREMENT' : '',
        spec.nullable || (primaryKey && spec.autoIncrement) ? '' : 'NOT NULL',
        fallback === null ? '' : `DEFAULT ${fallback}`,
    ].filter((part) => part !== '').join(' ')
}

const defaultKindOf = (value: string | null, quoted: boolean): ColumnSpec['defaultKind'] => {
    if (value === null) {
        return 'none'
    }

    if (/^null$/i.test(value)) {
        return 'null'
    }

    return quoted || /^-?\d+(\.\d+)?$/.test(value) ? 'value' : 'expression'
}

const specOf = (structure: TableStructure, name: string): ColumnSpec => {
    const column = structure.columns.find((item) => item.name === name)

    if (column === undefined) {
        throw new InvalidRequestError(`Unknown column ${name}`)
    }

    const value = column.defaultValue
    const quoted = value === null ? null : /^'((?:[^']|'')*)'$/s.exec(value)

    return {
        name: column.name,
        type: column.columnType === 'ANY' ? '' : column.columnType,
        nullable: column.nullable,
        defaultKind: defaultKindOf(value, quoted !== null),
        defaultValue: value === null ? '' : quoted === null ? value : quoted[1].replaceAll('\'\'', '\''),
        autoIncrement: /\bautoincrement\b/i.test(structure.createSql) && column.extra === 'auto_increment',
        comment: '',
        after: null,
    }
}

type Rebuild = {
    triggers: string[]
    columns: ColumnSpec[]
    renamed: Map<string, string>
    foreignKeys: ForeignKey[]
}

const rebuildPlan = (structure: TableStructure, change: Rebuild): AlterPlan => {
    const table = structure.table.name
    const create = structure.createSql.split('\n')[0]

    if (/\bcheck\s*\(/i.test(create) || structure.columns.some((column) => column.generated)) {
        throw new InvalidRequestError('This table has CHECK constraints or generated columns; change it with a '
            + 'statement in the query editor')
    }

    if (/\bwithout\s+rowid\b/i.test(create)) {
        throw new InvalidRequestError('WITHOUT ROWID tables can only be changed in the query editor')
    }

    const primaryKey = structure.primaryKey.map((name) => change.renamed.get(name) ?? name)
    const kept = change.columns.map((spec) => spec.name)
    const singleKey = primaryKey.length === 1 && change.columns
        .some((spec) => spec.name === primaryKey[0] && spec.autoIncrement)
    const temporary = `${table}__strata_rebuild`
    const definitions = [
        ...change.columns.map((spec) => columnDefinition(spec, singleKey && spec.name === primaryKey[0])),
        ...! singleKey && primaryKey.every((name) => kept.includes(name)) && primaryKey.length > 0
            ? [`PRIMARY KEY (${primaryKey.map(quote).join(', ')})`]
            : [],
        ...change.foreignKeys.map((key) => `FOREIGN KEY (${key.columns.map(quote)
            .join(', ')}) REFERENCES ${quote(key.referencedTable)} (${key.referencedColumns.map(quote).join(', ')}) `
            + `ON DELETE ${key.onDelete} ON UPDATE ${key.onUpdate}`),
    ]
    const sources = new Map([...change.renamed.entries()].map(([from, to]) => [to, from]))
    const copied = change.columns.filter((spec) => structure.columns
        .some((column) => column.name === (sources.get(spec.name) ?? spec.name)))
    const indexes = structure.createSql.split('\n').slice(1)
        .filter((statement) => /^create\s+(unique\s+)?index\b/i.test(statement))

    return plan([
        'PRAGMA foreign_keys = OFF',
        'PRAGMA legacy_alter_table = ON',
        `CREATE TABLE ${quote(temporary)} (\n    ${definitions.join(',\n    ')}\n)`,
        `INSERT INTO ${quote(temporary)} (${copied.map((spec) => quote(spec.name)).join(', ')}) SELECT `
            + `${copied.map((spec) => quote(sources.get(spec.name) ?? spec.name)).join(', ')} FROM ${quote(table)}`,
        `DROP TABLE ${quote(table)}`,
        `ALTER TABLE ${quote(temporary)} RENAME TO ${quote(table)}`,
        ...indexes.map((statement) => statement.replace(/;$/, '')),
        ...change.triggers,
        'PRAGMA foreign_key_check',
        'PRAGMA foreign_keys = ON',
    ])
}

const knownColumns = (structure: TableStructure, names: string[]): string => {
    if (names.length === 0) {
        throw new InvalidRequestError('Choose at least one column')
    }

    for (const name of names) {
        if (! structure.columns.some((column) => column.name === name)) {
            throw new InvalidRequestError(`Unknown column ${name}`)
        }
    }

    return names.map(quote).join(', ')
}

const withPosition = (columns: ColumnSpec[], spec: ColumnSpec): ColumnSpec[] => {
    if (spec.after === null) {
        return [...columns, spec]
    }

    const index = spec.after === '' ? 0 : columns.findIndex((column) => column.name === spec.after) + 1

    return [...columns.slice(0, index), spec, ...columns.slice(index)]
}

export const planAlter = (client: SqliteClient, database: string, structure: TableStructure, request: AlterRequest):
    AlterPlan => {
    const table = quote(structure.table.name)
    const specs = () => structure.columns.map((column) => specOf(structure, column.name))
    const triggers = all<{
        sql: string
    }>(client.read(database), 'SELECT sql FROM sqlite_schema WHERE type = \'trigger\' AND tbl_name = ? '
        + 'AND sql IS NOT NULL', [structure.table.name]).map((row) => row.sql)

    switch (request.operation) {
        case 'addColumn': {
            const last = structure.columns.at(-1)?.name ?? null
            const elsewhere = request.column.after !== null && request.column.after !== last

            if (request.column.generated && (request.column.generated.stored || elsewhere)) {
                throw new InvalidRequestError('SQLite adds only virtual generated columns, at the end of the table')
            }

            if (elsewhere) {
                return rebuildPlan(structure, {
                    triggers,
                    columns: withPosition(specs(), request.column),
                    renamed: new Map(),
                    foreignKeys: structure.foreignKeys,
                })
            }

            return plan([`ALTER TABLE ${table} ADD COLUMN ${columnDefinition(request.column, false)}`])
        }

        case 'modifyColumn': {
            if (request.column.generated) {
                throw new InvalidRequestError('SQLite cannot turn a column into a generated one; add a new column')
            }

            const current = specOf(structure, request.original)
            const rest = specs().filter((spec) => spec.name !== request.original)
            const position = specs().findIndex((spec) => spec.name === request.original)
            const before = position <= 0 ? '' : structure.columns[position - 1].name
            const moved = request.column.after !== null && request.column.after !== before
            const changed = {
                ...request.column,
                autoIncrement: current.autoIncrement,
                after: null,
            }
            const onlyName = changed.name !== current.name && JSON.stringify({
                ...changed,
                name: current.name,
            }) === JSON.stringify(current)

            if (onlyName && ! moved) {
                return plan([`ALTER TABLE ${table} RENAME COLUMN ${quote(current.name)} TO `
                    + identifier(changed.name, 'column')])
            }

            const columns = moved
                ? withPosition(rest, {
                    ...changed,
                    after: request.column.after,
                })
                : [...rest.slice(0, position), changed, ...rest.slice(position)]

            return rebuildPlan(structure, {
                triggers,
                columns,
                renamed: new Map([[current.name, changed.name]]),
                foreignKeys: structure.foreignKeys.map((key) => ({
                    ...key,
                    columns: key.columns.map((column) => column === current.name ? changed.name : column),
                })),
            })
        }

        case 'dropColumn':
            knownColumns(structure, [request.column])

            return plan([`ALTER TABLE ${table} DROP COLUMN ${quote(request.column)}`], true)
        case 'addIndex':
            if (request.kind === 'fulltext') {
                throw new InvalidRequestError('SQLite has no FULLTEXT index; create an FTS5 table in the query editor')
            }

            return plan([`CREATE ${request.kind === 'unique' ? 'UNIQUE INDEX' : 'INDEX'} `
                + `${identifier(request.name, 'index')} ON ${table} (${knownColumns(structure, request.columns)})`])
        case 'dropIndex': {
            const index = structure.indexes.find((item) => item.name === request.name)

            if (index === undefined || index.primary || request.name.startsWith('sqlite_autoindex_')) {
                throw new InvalidRequestError(`Index ${request.name} cannot be dropped`)
            }

            return plan([`DROP INDEX ${quote(request.name)}`], true)
        }

        case 'addForeignKey': {
            const onDelete = request.onDelete.toUpperCase()
            const onUpdate = request.onUpdate.toUpperCase()

            if (! referentialActions.has(onDelete) || ! referentialActions.has(onUpdate)) {
                throw new InvalidRequestError('Unknown referential action')
            }

            if (request.referencedColumns.length !== request.columns.length) {
                throw new InvalidRequestError('Choose the same number of local and referenced columns')
            }

            knownColumns(structure, request.columns)

            if (! listTables(client, database).some((item) => item.name === request.referencedTable)) {
                throw new InvalidRequestError(`Unknown table ${request.referencedTable}`)
            }

            return rebuildPlan(structure, {
                triggers,
                columns: specs(),
                renamed: new Map(),
                foreignKeys: [...structure.foreignKeys, {
                    name: request.name,
                    table: structure.table.name,
                    columns: request.columns,
                    referencedDatabase: database,
                    referencedTable: request.referencedTable,
                    referencedColumns: request.referencedColumns,
                    onDelete,
                    onUpdate,
                    inferred: false,
                }],
            })
        }

        case 'dropForeignKey':
            if (! structure.foreignKeys.some((key) => key.name === request.name)) {
                throw new InvalidRequestError(`Unknown foreign key ${request.name}`)
            }

            return rebuildPlan(structure, {
                triggers,
                columns: specs(),
                renamed: new Map(),
                foreignKeys: structure.foreignKeys.filter((key) => key.name !== request.name),
            })
        case 'renameTable': {
            const name = request.name.trim()

            if (listTables(client, database).some((item) => item.name === name)) {
                throw new InvalidRequestError(`Table ${name} already exists`)
            }

            return plan([`ALTER TABLE ${table} RENAME TO ${identifier(name, 'table')}`])
        }

        case 'addCheck':
        case 'dropCheck':
            throw new InvalidRequestError('SQLite cannot change CHECK constraints of an existing table')
        case 'changeEngine':
        case 'convertCollation':
        case 'setTableComment':
        case 'setAutoIncrement':
            throw new InvalidRequestError('SQLite tables have no storage engine, collation, comment or '
                + 'AUTO_INCREMENT setting')
        case 'copyTable': {
            assertSameDatabase(database, request.database)

            const name = copyTarget(structure, request.name)
            const copy = identifier(name, 'table')
            const [definition] = all<{
                sql: string
            }>(client.read(database), 'SELECT sql FROM sqlite_schema WHERE type = \'table\' AND name = ?', [
                structure.table.name,
            ])
            const create = (definition?.sql ?? '').replace(
                /^\s*CREATE\s+TABLE\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/i,
                `CREATE TABLE ${copy}`,
            )

            if (listTables(client, database).some((item) => item.name === name)) {
                throw new InvalidRequestError(`Table ${name} already exists`)
            }

            const source = structure.table.name
            const indexes = all<{
                name: string
                sql: string
            }>(client.read(database), 'SELECT name, sql FROM sqlite_schema WHERE type = \'index\' AND tbl_name = ? '
                + 'AND sql IS NOT NULL', [source]).map((index) => index.sql.replace(
                /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?.+?\s+ON\s+.+?\s*\(/is,
                (_match, unique: string | undefined) => `CREATE ${unique === undefined ? '' : 'UNIQUE '}INDEX `
                    + `${quote(index.name.startsWith(source) ? `${name}${index.name.slice(source.length)}`
                        : `${name}_${index.name}`)} ON ${copy} (`,
            ))
            const columns = copiedColumns(structure, quote)

            return plan([
                create,
                ...indexes,
                ...request.withData ? [`INSERT INTO ${copy} (${columns}) SELECT ${columns} FROM ${table}`] : [],
            ])
        }

        case 'truncateTable':
            return plan([`DELETE FROM ${table}`], true)
        case 'dropTable':
            return plan([`DROP ${structure.table.type === 'view' ? 'VIEW' : 'TABLE'} ${table}`], true)
    }
}

const createIndexPattern = /^CREATE INDEX "((?:[^"]|"")+)" ON "((?:[^"]|"")+)" \([^;]+\);?$/

export const tryIndex = (client: SqliteClient, database: string, indexSql: string): TriedIndex => {
    const match = createIndexPattern.exec(indexSql.trim())

    if (match === null) {
        throw new InvalidRequestError('Only an index suggested by the advisor can be tried')
    }

    client.open(database).exec(indexSql)

    return {
        table: match[2].replaceAll('""', '"'),
        indexName: match[1].replaceAll('""', '"'),
    }
}

export const dropIndex = (client: SqliteClient, database: string, table: string, indexName: string): void => {
    const exists = all(client.read(database), 'SELECT 1 FROM sqlite_schema WHERE type = \'index\' AND name = ? '
        + 'AND tbl_name = ?', [indexName, table]).length > 0

    if (! exists) {
        throw new NotFoundError(`Index ${indexName} does not exist on ${table}`)
    }

    client.open(database).exec(`DROP INDEX ${quote(indexName)}`)
}

export const planCreateTable = (request: CreateTableRequest): AlterPlan => {
    const checked = checkCreateTable(request)
    const inline = checked.primaryKey.length === 1
        && checked.columns.some((spec) => spec.name === checked.primaryKey[0] && spec.autoIncrement)
    const definitions = checked.columns.map((spec) => columnDefinition(spec, inline
        && spec.name === checked.primaryKey[0]))

    if (! inline && checked.primaryKey.length > 0) {
        definitions.push(`PRIMARY KEY (${checked.primaryKey.map(quote).join(', ')})`)
    }

    return plan([`CREATE TABLE ${identifier(checked.name, 'table')} (\n    ${definitions.join(',\n    ')}\n)`])
}
