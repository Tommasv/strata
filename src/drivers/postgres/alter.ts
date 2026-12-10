import { InvalidRequestError } from '../errors.js'
import { checkedExpression } from '../expression.js'
import { assertSameDatabase, copiedColumns, copyTarget } from '../copyTable.js'
import { checkCreateTable } from '../createTable.js'
import type { AlterPlan, AlterRequest, Column, ColumnSpec, CreateTableRequest, TableStructure } from '../types.js'
import { tableNameOf } from './browse.js'
import { inTransaction, select, serverVersion, withConnection, type PgClient } from './client.js'
import { listTables, resolveTable } from './introspect.js'
import { defaultSchema, literal, qualify, quote, type TableName } from './sql.js'

const typePattern = new RegExp('^(?:[a-z_][a-z0-9_]*\\.)?[a-z_][a-z0-9_]*(?: [a-z_][a-z0-9_]*)*'
    + '(?:\\(\\s*\\d+\\s*(?:,\\s*-?\\d+\\s*)?\\))?(?: with(?:out)? time zone)?(?:\\[\\])*$', 'i')

const expressionDefaults = new RegExp('^(?:current_timestamp(?:\\(\\d\\))?|localtimestamp(?:\\(\\d\\))?|current_date'
    + '|current_time|now\\(\\)|gen_random_uuid\\(\\)|true|false|null)$', 'i')

const referentialActions = new Set(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT'])

const identifier = (name: string, what: string): string => {
    if (! /^[^\0]{1,63}$/.test(name)) {
        throw new InvalidRequestError(`Invalid ${what} name`)
    }

    return quote(name)
}

const columnType = (spec: ColumnSpec): string => {
    const type = spec.type.trim().replace(/\s+/g, ' ')

    if (! typePattern.test(type)) {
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
        return literal(spec.defaultValue)
    }

    const expression = spec.defaultValue.trim()

    if (! expressionDefaults.test(expression)) {
        throw new InvalidRequestError('Default expression must be CURRENT_TIMESTAMP, CURRENT_DATE, NOW(), '
            + 'GEN_RANDOM_UUID(), TRUE or FALSE')
    }

    return expression.toUpperCase()
}

const typeAliases: Record<string, string> = {
    'int': 'integer',
    'int4': 'integer',
    'int8': 'bigint',
    'int2': 'smallint',
    'bool': 'boolean',
    'float4': 'real',
    'float8': 'double precision',
    'decimal': 'numeric',
    'varchar': 'character varying',
    'char': 'character',
    'bpchar': 'character',
    'timestamp': 'timestamp without time zone',
    'timestamptz': 'timestamp with time zone',
    'time': 'time without time zone',
    'timetz': 'time with time zone',
}

const canonicalType = (type: string): string => {
    const match = /^([a-z0-9_ ]+?)\s*(\(.*\))?((?:\[\])*)$/.exec(type.toLowerCase().replace(/\s+/g, ' ').trim())

    if (match === null) {
        return type.toLowerCase()
    }

    const size = (match[2] ?? '').replace(/\s+/g, '')

    return `${typeAliases[match[1]] ?? match[1]}${size}${match[3]}`
}

const literalValue = (expression: string): string | null => {
    const quoted = /^'((?:[^']|'')*)'(?:::[\w ]+)?$/s.exec(expression)

    if (quoted !== null) {
        return quoted[1].replaceAll('\'\'', '\'')
    }

    return /^-?\d+(?:\.\d+)?$/.test(expression) ? expression : null
}

const sameDefault = (spec: ColumnSpec, current: string | null): boolean => {
    if (spec.defaultKind === 'none') {
        return current === null
    }

    if (spec.defaultKind === 'null') {
        return current !== null && /^NULL(?:::[\w ]+)?$/i.test(current)
    }

    if (spec.defaultKind === 'expression') {
        return spec.defaultValue.trim() === current
    }

    return current !== null && literalValue(current) === spec.defaultValue
}

const isIdentity = (column: Column): boolean => column.extra.startsWith('identity')

const knownColumn = (table: TableStructure, name: string): Column => {
    const column = table.columns.find((item) => item.name === name)

    if (column === undefined) {
        throw new InvalidRequestError(`Unknown column ${name}`)
    }

    return column
}

const knownColumns = (table: TableStructure, columns: string[]): string => {
    if (columns.length === 0) {
        throw new InvalidRequestError('Choose at least one column')
    }

    return columns.map((column) => quote(knownColumn(table, column).name)).join(', ')
}

const plan = (statements: string[], destructive = false): AlterPlan => {
    if (statements.length === 0) {
        throw new InvalidRequestError('Nothing changes')
    }

    return {
        sql: statements.map((statement) => `${statement};`).join('\n'),
        statements,
        destructive,
    }
}

const commentSql = (target: string, column: string, comment: string): string =>
    `COMMENT ON COLUMN ${target}.${quote(column)} IS ${comment === '' ? 'NULL' : literal(comment)}`

const generatedSql = (generated: NonNullable<ColumnSpec['generated']>): string =>
    ` GENERATED ALWAYS AS (${checkedExpression(generated.expression, 'generation expression')}) `
    + (generated.stored ? 'STORED' : 'VIRTUAL')

const columnDefinition = (spec: ColumnSpec): string => {
    if (spec.generated) {
        return `${spec.nullable ? '' : ' NOT NULL'}${generatedSql(spec.generated)}`
    }

    const fallback = spec.autoIncrement ? null : defaultSql(spec)

    return [
        spec.nullable ? '' : ' NOT NULL',
        fallback === null ? '' : ` DEFAULT ${fallback}`,
        spec.autoIncrement ? ' GENERATED BY DEFAULT AS IDENTITY' : '',
    ].join('')
}

const addColumn = (target: string, spec: ColumnSpec): AlterPlan => {
    const name = identifier(spec.name.trim(), 'column')
    const statements = [`ALTER TABLE ${target} ADD COLUMN ${name} ${columnType(spec)}${columnDefinition(spec)}`]

    if (spec.comment !== '') {
        statements.push(commentSql(target, spec.name.trim(), spec.comment))
    }

    return plan(statements)
}

export const planCreateTable = (request: CreateTableRequest): AlterPlan => {
    const checked = checkCreateTable(request)

    identifier(checked.name, 'table')

    const target = qualify({
        schema: defaultSchema,
        table: checked.name,
    })
    const definitions = checked.columns.map((spec) => `${identifier(spec.name, 'column')} ${columnType(spec)}`
        + columnDefinition(spec))

    if (checked.primaryKey.length > 0) {
        definitions.push(`PRIMARY KEY (${checked.primaryKey.map(quote).join(', ')})`)
    }

    return plan([
        `CREATE TABLE ${target} (\n    ${definitions.join(',\n    ')}\n)`,
        ...checked.columns.filter((spec) => spec.comment !== '')
            .map((spec) => commentSql(target, spec.name, spec.comment)),
    ])
}

const generationChanges = (target: string, column: string, current: Column, spec: ColumnSpec, version: number):
    string[] => {
    if (! spec.generated) {
        return [`ALTER TABLE ${target} ALTER COLUMN ${column} DROP EXPRESSION`]
    }

    if (current.expression === undefined) {
        throw new InvalidRequestError('PostgreSQL cannot turn a column into a generated one; add a new column')
    }

    if (spec.generated.stored !== (current.extra === 'STORED GENERATED')) {
        throw new InvalidRequestError('PostgreSQL cannot switch a generated column between stored and virtual')
    }

    const expression = checkedExpression(spec.generated.expression, 'generation expression')

    if (expression !== current.expression && version < 170000) {
        throw new InvalidRequestError('Changing the expression of a generated column needs PostgreSQL 17; '
            + 'add a new column instead')
    }

    return expression === current.expression
        ? []
        : [`ALTER TABLE ${target} ALTER COLUMN ${column} SET EXPRESSION AS (${expression})`]
}

const modifyColumn = (target: string, table: TableStructure, original: string, spec: ColumnSpec, version: number):
    AlterPlan => {
    const current = knownColumn(table, original)
    const name = spec.name.trim()
    const type = columnType(spec)
    const statements: string[] = []
    const column = quote(name)

    if (name !== current.name) {
        statements.push(`ALTER TABLE ${target} RENAME COLUMN ${quote(current.name)} TO ${identifier(name, 'column')}`)
    }

    if (canonicalType(type) !== canonicalType(current.columnType)) {
        statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} TYPE ${type}`
            + (current.expression === undefined ? ` USING ${column}::${type}` : ''))
    }

    if (spec.nullable !== current.nullable) {
        statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} ${spec.nullable ? 'DROP' : 'SET'} NOT NULL`)
    }

    if (current.expression !== undefined || spec.generated) {
        statements.push(...generationChanges(target, column, current, spec, version))

        if (spec.comment !== current.comment) {
            statements.push(commentSql(target, name, spec.comment))
        }

        return plan(statements)
    }

    if (spec.autoIncrement && ! isIdentity(current)) {
        if (current.defaultValue !== null) {
            statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} DROP DEFAULT`)
        }

        statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} ADD GENERATED BY DEFAULT AS IDENTITY`)
    } else if (! spec.autoIncrement && isIdentity(current)) {
        statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} DROP IDENTITY`)
    }

    if (! spec.autoIncrement && ! sameDefault(spec, current.defaultValue)) {
        const fallback = defaultSql(spec)

        if (fallback === null) {
            statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} DROP DEFAULT`)
        } else {
            statements.push(`ALTER TABLE ${target} ALTER COLUMN ${column} SET DEFAULT ${fallback}`)
        }
    }

    if (spec.comment !== current.comment) {
        statements.push(commentSql(target, name, spec.comment))
    }

    return plan(statements)
}

const backingConstraint = async (client: PgClient, database: string, name: TableName, index: string):
    Promise<string | null> => {
    const [row] = await select<{
        name: string
    }>(client.pool(database), `
        SELECT c.conname AS name
        FROM pg_constraint c JOIN pg_class i ON i.oid = c.conindid JOIN pg_namespace n ON n.oid = i.relnamespace
        WHERE n.nspname = $1 AND i.relname = $2 AND c.contype IN ('p', 'u', 'x')
            AND c.conrelid = (quote_ident($1) || '.' || quote_ident($3))::regclass
    `, [name.schema, index, name.table])

    return row?.name ?? null
}

const renameTable = async (client: PgClient, database: string, name: TableName, target: string, wanted: string):
    Promise<AlterPlan> => {
    const schemas = new Set((await listTables(client, database)).map((table) => table.schema ?? defaultSchema))
    const dot = wanted.indexOf('.')
    const next = dot > 0 && schemas.has(wanted.slice(0, dot))
        ? {
            schema: wanted.slice(0, dot),
            table: wanted.slice(dot + 1),
        }
        : {
            schema: name.schema,
            table: wanted,
        }
    const statements: string[] = []

    if (next.schema !== name.schema) {
        statements.push(`ALTER TABLE ${target} SET SCHEMA ${quote(next.schema)}`)
    }

    if (next.table !== name.table) {
        statements.push(`ALTER TABLE ${qualify({
            schema: next.schema,
            table: name.table,
        })} RENAME TO ${identifier(next.table, 'table')}`)
    }

    return plan(statements)
}

const copyTable = (table: TableStructure, name: TableName, target: string, wanted: string, withData: boolean):
    AlterPlan => {
    const copyName = {
        schema: name.schema,
        table: copyTarget(table, wanted),
    }
    const copy = qualify(copyName)

    identifier(copyName.table, 'table')

    const statements = [`CREATE TABLE ${copy} (LIKE ${target} INCLUDING ALL)`]

    if (withData) {
        const columns = copiedColumns(table, quote)

        statements.push(`INSERT INTO ${copy} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${target}`)
        statements.push(...table.columns.filter(isIdentity).map((column) => 'SELECT setval(pg_get_serial_sequence('
            + `${literal(copy)}, ${literal(column.name)}), COALESCE(MAX(${quote(column.name)}), 0) + 1, false) `
            + `FROM ${copy}`))
    }

    return plan(statements)
}

export const planAlter = async (client: PgClient, database: string, table: TableStructure, request: AlterRequest):
    Promise<AlterPlan> => {
    const name = tableNameOf(table.table)
    const target = qualify(name)

    switch (request.operation) {
        case 'addColumn':
            return addColumn(target, request.column)
        case 'modifyColumn':
            return modifyColumn(target, table, request.original, request.column, await serverVersion(client))
        case 'dropColumn':
            return plan([`ALTER TABLE ${target} DROP COLUMN ${knownColumns(table, [request.column])}`], true)
        case 'addIndex': {
            if (request.kind === 'fulltext') {
                throw new InvalidRequestError('PostgreSQL has no FULLTEXT index; add a GIN index in the query editor')
            }

            return plan([`CREATE ${request.kind === 'unique' ? 'UNIQUE INDEX' : 'INDEX'} `
                + `${identifier(request.name, 'index')} ON ${target} (${knownColumns(table, request.columns)})`])
        }

        case 'dropIndex': {
            if (! table.indexes.some((index) => index.name === request.name)) {
                throw new InvalidRequestError(`Unknown index ${request.name}`)
            }

            const constraint = await backingConstraint(client, database, name, request.name)

            return plan([constraint === null
                ? `DROP INDEX ${quote(name.schema)}.${quote(request.name)}`
                : `ALTER TABLE ${target} DROP CONSTRAINT ${quote(constraint)}`], true)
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

            const referenced = await resolveTable(client, database, request.referencedTable)

            return plan([`ALTER TABLE ${target} ADD CONSTRAINT ${identifier(request.name, 'constraint')} FOREIGN KEY `
                + `(${knownColumns(table, request.columns)}) REFERENCES ${qualify(referenced)} `
                + `(${request.referencedColumns.map((column) => identifier(column, 'column')).join(', ')}) `
                + `ON DELETE ${onDelete} ON UPDATE ${onUpdate}`])
        }

        case 'dropForeignKey':
            if (! table.foreignKeys.some((key) => key.name === request.name && ! key.inferred)) {
                throw new InvalidRequestError(`Unknown foreign key ${request.name}`)
            }

            return plan([`ALTER TABLE ${target} DROP CONSTRAINT ${quote(request.name)}`])
        case 'addCheck':
            return plan([`ALTER TABLE ${target} ADD CONSTRAINT ${identifier(request.name.trim(), 'constraint')} `
                + `CHECK (${checkedExpression(request.expression, 'check condition')})`])
        case 'dropCheck':
            if (! table.checks.some((check) => check.name === request.name)) {
                throw new InvalidRequestError(`Unknown check ${request.name}`)
            }

            return plan([`ALTER TABLE ${target} DROP CONSTRAINT ${quote(request.name)}`])
        case 'renameTable':
            return renameTable(client, database, name, target, request.name.trim())
        case 'setTableComment':
            return plan([`COMMENT ON ${table.table.type === 'view' ? 'VIEW' : 'TABLE'} ${target} IS `
                + `${request.comment === '' ? 'NULL' : literal(request.comment)}`])
        case 'changeEngine':
        case 'convertCollation':
        case 'setAutoIncrement':
            throw new InvalidRequestError('PostgreSQL tables have no storage engine, table collation or '
                + 'AUTO_INCREMENT value')
        case 'copyTable':
            assertSameDatabase(database, request.database)

            return copyTable(table, name, target, request.name, request.withData)
        case 'truncateTable':
            return plan([`TRUNCATE TABLE ${target} RESTART IDENTITY`], true)
        case 'dropTable':
            return plan([`${table.table.type === 'view' ? 'DROP VIEW' : 'DROP TABLE'} ${target}`], true)
    }
}

export const runAlter = async (client: PgClient, database: string, alter: AlterPlan): Promise<void> => {
    await withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        for (const statement of alter.statements) {
            await connection.query(statement)
        }
    }))
}
