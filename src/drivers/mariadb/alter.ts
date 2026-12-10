import { escape } from 'mysql2'
import { qualified, quoteIdentifier } from '../../sql.js'
import { copiedColumns, copyTarget } from '../copyTable.js'
import { checkCreateTable } from '../createTable.js'
import { checkedExpression } from '../expression.js'
import type { AlterPlan, AlterRequest, ColumnSpec, CreateTableRequest, TableStructure } from '../types.js'
import { InvalidRequestError } from './browse.js'

export type { AlterPlan, AlterRequest, ColumnSpec }

const typePatterns = [
    /^(tiny|small|medium|big)?int(\(\d+\))?( unsigned)?( zerofill)?$/i,
    /^(decimal|numeric|float|double)(\(\d+(,\s*\d+)?\))?( unsigned)?$/i,
    /^(var)?(char|binary)\(\d+\)$/i,
    /^(tiny|medium|long)?(text|blob)$/i,
    /^(date|datetime(\(\d\))?|timestamp(\(\d\))?|time(\(\d\))?|year|json|bit(\(\d+\))?|bool(ean)?|uuid|inet4|inet6)$/i,
    /^(enum|set)\((\s*'(?:[^'\\]|\\.|'')*'\s*,?)+\)$/i,
]

const expressionDefaults = /^(current_timestamp(\(\d?\))?|now\(\)|uuid\(\)|curdate\(\)|null)$/i

const referentialActions = new Set(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT'])

const identifier = (name: string, what: string): string => {
    if (! /^[^`\0]{1,64}$/.test(name)) {
        throw new InvalidRequestError(`Invalid ${what} name`)
    }

    return quoteIdentifier(name)
}

const columnTail = (column: ColumnSpec, existing: string[]): string[] => {
    const parts: string[] = []

    if (column.comment !== '') {
        parts.push(`COMMENT ${escape(column.comment)}`)
    }

    if (column.after === '') {
        parts.push('FIRST')
    } else if (column.after !== null) {
        if (! existing.includes(column.after)) {
            throw new InvalidRequestError(`Unknown column ${column.after}`)
        }

        parts.push(`AFTER ${quoteIdentifier(column.after)}`)
    }

    return parts
}

export const columnSql = (column: ColumnSpec, existing: string[]): string => {
    const type = column.type.trim().replace(/\s+/g, ' ')

    if (! typePatterns.some((pattern) => pattern.test(type))) {
        throw new InvalidRequestError(`Unsupported column type ${type}`)
    }

    const parts = [identifier(column.name, 'column'), type]

    if (column.generated) {
        const expression = checkedExpression(column.generated.expression, 'generation expression')
        const kind = column.generated.stored ? 'STORED' : 'VIRTUAL'

        return [...parts, `GENERATED ALWAYS AS (${expression}) ${kind}`, ...columnTail(column, existing)].join(' ')
    }

    parts.push(column.nullable ? 'NULL' : 'NOT NULL')

    if (column.defaultKind === 'null') {
        parts.push('DEFAULT NULL')
    } else if (column.defaultKind === 'value') {
        parts.push(`DEFAULT ${escape(column.defaultValue)}`)
    } else if (column.defaultKind === 'expression') {
        if (! expressionDefaults.test(column.defaultValue.trim())) {
            throw new InvalidRequestError('Default expression must be CURRENT_TIMESTAMP, NOW(), UUID() or CURDATE()')
        }

        parts.push(`DEFAULT ${column.defaultValue.trim().toUpperCase()}`)
    }

    if (column.autoIncrement) {
        parts.push('AUTO_INCREMENT')
    }

    parts.push(...columnTail(column, existing))

    return parts.join(' ')
}

const storageOf = (extra: string): 'plain' | 'stored' | 'virtual' => {
    if (/virtual generated/i.test(extra)) {
        return 'virtual'
    }

    return /stored generated|persistent/i.test(extra) ? 'stored' : 'plain'
}

const knownColumns = (table: TableStructure, columns: string[]): string => {
    if (columns.length === 0) {
        throw new InvalidRequestError('Choose at least one column')
    }

    for (const column of columns) {
        if (! table.columns.some((item) => item.name === column)) {
            throw new InvalidRequestError(`Unknown column ${column}`)
        }
    }

    return columns.map(quoteIdentifier).join(', ')
}

const single = (sql: string, destructive = false): AlterPlan => ({
    sql,
    statements: [sql],
    destructive,
})

export const buildAlter = (database: string, table: TableStructure, request: AlterRequest): AlterPlan => {
    const target = qualified(database, table.table.name)
    const existing = table.columns.map((item) => item.name)
    const alter = (body: string, destructive = false): AlterPlan => single(`ALTER TABLE ${target} ${body}`,
        destructive)

    switch (request.operation) {
        case 'addColumn':
            return alter(`ADD COLUMN ${columnSql(request.column, existing)}`)
        case 'modifyColumn': {
            const current = table.columns.find((item) => item.name === request.original)

            if (current === undefined) {
                throw new InvalidRequestError(`Unknown column ${request.original}`)
            }

            const before = storageOf(current.extra)
            const next = request.column.generated ? request.column.generated.stored ? 'stored' : 'virtual' : 'plain'

            if (before !== next && (before === 'virtual' || next === 'virtual')) {
                throw new InvalidRequestError('MariaDB cannot turn a virtual column into a stored or plain one, or '
                    + 'the other way round; add a new column instead')
            }

            return alter(`CHANGE COLUMN ${quoteIdentifier(request.original)} ${columnSql(request.column, existing)}`)
        }

        case 'dropColumn':
            return alter(`DROP COLUMN ${knownColumns(table, [request.column])}`, true)
        case 'addIndex': {
            const kinds = {
                index: 'INDEX',
                unique: 'UNIQUE INDEX',
                fulltext: 'FULLTEXT INDEX',
            }
            const kind = kinds[request.kind]

            return alter(`ADD ${kind} ${identifier(request.name, 'index')} (${knownColumns(table, request.columns)})`)
        }

        case 'dropIndex':
            if (! table.indexes.some((index) => index.name === request.name)) {
                throw new InvalidRequestError(`Unknown index ${request.name}`)
            }

            return alter(
                request.name === 'PRIMARY' ? 'DROP PRIMARY KEY' : `DROP INDEX ${quoteIdentifier(request.name)}`,
                true,
            )
        case 'addForeignKey': {
            const onDelete = request.onDelete.toUpperCase()
            const onUpdate = request.onUpdate.toUpperCase()

            if (! referentialActions.has(onDelete) || ! referentialActions.has(onUpdate)) {
                throw new InvalidRequestError('Unknown referential action')
            }

            if (request.referencedColumns.length !== request.columns.length) {
                throw new InvalidRequestError('Choose the same number of local and referenced columns')
            }

            return alter(`ADD CONSTRAINT ${identifier(request.name, 'constraint')} FOREIGN KEY `
                + `(${knownColumns(table, request.columns)}) REFERENCES `
                + `${identifier(request.referencedTable, 'table')} `
                + `(${request.referencedColumns.map((column) => identifier(column, 'column')).join(', ')}) `
                + `ON DELETE ${onDelete} ON UPDATE ${onUpdate}`)
        }

        case 'dropForeignKey':
            if (! table.foreignKeys.some((key) => key.name === request.name && ! key.inferred)) {
                throw new InvalidRequestError(`Unknown foreign key ${request.name}`)
            }

            return alter(`DROP FOREIGN KEY ${quoteIdentifier(request.name)}`)
        case 'addCheck':
            return alter(`ADD CONSTRAINT ${identifier(request.name.trim(), 'constraint')} `
                + `CHECK (${checkedExpression(request.expression, 'check condition')})`)
        case 'dropCheck':
            if (! table.checks.some((check) => check.name === request.name)) {
                throw new InvalidRequestError(`Unknown check ${request.name}`)
            }

            return alter(`DROP CONSTRAINT ${quoteIdentifier(request.name)}`)
        case 'renameTable':
            identifier(request.name.trim(), 'table')

            return single(`RENAME TABLE ${target} TO ${qualified(database, request.name.trim())}`)
        case 'changeEngine':
            if (! /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(request.engine)) {
                throw new InvalidRequestError('Unknown storage engine')
            }

            return alter(`ENGINE = ${request.engine}`)
        case 'convertCollation': {
            if (! /^[a-z0-9]+(_[a-z0-9]+)*$/i.test(request.collation)) {
                throw new InvalidRequestError('Unknown collation')
            }

            return alter(`CONVERT TO CHARACTER SET ${request.collation.split('_')[0]} COLLATE ${request.collation}`)
        }

        case 'setTableComment':
            return alter(`COMMENT = ${escape(request.comment)}`)
        case 'setAutoIncrement':
            if (! Number.isSafeInteger(request.value) || request.value < 1) {
                throw new InvalidRequestError('The next value must be a whole number from 1')
            }

            return alter(`AUTO_INCREMENT = ${request.value}`)
        case 'copyTable': {
            const into = request.database ?? database
            const name = copyTarget(table, request.name, into !== database)

            identifier(name, 'table')

            const copy = qualified(into, name)
            const statements = [`CREATE TABLE ${copy} LIKE ${target}`]

            if (request.withData) {
                const columns = copiedColumns(table, quoteIdentifier)

                statements.push(`INSERT INTO ${copy} (${columns}) SELECT ${columns} FROM ${target}`)
            }

            return {
                sql: statements.map((statement) => `${statement};`).join('\n'),
                statements,
                destructive: false,
            }
        }

        case 'truncateTable':
            return single(`TRUNCATE TABLE ${target}`, true)
        case 'dropTable':
            return single(`${table.table.type === 'view' ? 'DROP VIEW' : 'DROP TABLE'} ${target}`, true)
    }
}

export const buildCreateTable = (database: string, request: CreateTableRequest): AlterPlan => {
    const checked = checkCreateTable(request)
    const definitions = checked.columns.map((column) => columnSql(column, []))

    identifier(checked.name, 'table')

    if (checked.primaryKey.length > 0) {
        definitions.push(`PRIMARY KEY (${checked.primaryKey.map(quoteIdentifier).join(', ')})`)
    }

    return single(`CREATE TABLE ${qualified(database, checked.name)} (\n    `
        + `${definitions.join(',\n    ')}\n)`)
}
