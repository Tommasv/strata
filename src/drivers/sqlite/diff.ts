import { openDatabase } from '../../sqliteBinding.js'
import { InvalidRequestError } from '../errors.js'
import { normalizeRow } from '../postgres/client.js'
import type { Row, RowDiff, SchemaDiff, TableChange } from '../types.js'
import { all, type Connection, type SqliteClient } from './client.js'
import { quote } from './sql.js'

type ColumnInfo = {
    name: string
    type: string
    notnull: number
    dflt_value: string | null
    pk: number
    hidden: number
}

type TableSchema = {
    name: string
    sql: string
    columns: ColumnInfo[]
    indexes: Map<string, string>
    foreignKeys: string[]
}

const readSchema = (connection: Connection): Map<string, TableSchema> => new Map(all<{
    name: string
    sql: string
}>(connection, `SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL
    AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`).map((table) => [table.name, {
    name: table.name,
    sql: table.sql,
    columns: all<ColumnInfo>(connection, `PRAGMA table_xinfo(${quote(table.name)})`)
        .filter((column) => column.hidden !== 1),
    indexes: new Map(all<{
        name: string
        sql: string
    }>(connection, 'SELECT name, sql FROM sqlite_schema WHERE type = \'index\' AND tbl_name = ? AND sql IS NOT NULL',
        [table.name]).map((index) => [index.name, index.sql])),
    foreignKeys: all<{
        id: number
        table: string
        from: string
        to: string | null
        on_update: string
        on_delete: string
    }>(connection, `PRAGMA foreign_key_list(${quote(table.name)})`)
        .map((key) => `${key.from} → ${key.table}.${key.to ?? '(primary key)'} on delete ${key.on_delete}`)
        .sort(),
}]))

const describe = (column: ColumnInfo): string => [
    column.type === '' ? 'ANY' : column.type,
    column.notnull === 1 ? 'NOT NULL' : 'NULL',
    column.dflt_value === null ? '' : `DEFAULT ${column.dflt_value}`,
    column.pk > 0 ? `PK${column.pk}` : '',
    column.hidden > 1 ? 'GENERATED' : '',
].filter((part) => part !== '').join(' ')

const renamedCreate = (sql: string, name: string): string => sql.replace(
    /^(\s*create\s+table\s+(?:if\s+not\s+exists\s+)?)("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i,
    `$1${quote(name)}`,
)

const columnDefinition = (sql: string, column: string): string | null => {
    const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'))
    const parts: string[] = []
    let depth = 0
    let current = ''
    let quoted: string | null = null

    for (const char of body) {
        if (quoted !== null) {
            quoted = char === quoted ? null : quoted
        } else if (char === '\'' || char === '"' || char === '`') {
            quoted = char
        } else if (char === '(') {
            depth++
        } else if (char === ')') {
            depth--
        } else if (char === ',' && depth === 0) {
            parts.push(current.trim())
            current = ''
            continue
        }

        current += char
    }

    parts.push(current.trim())

    return parts.find((part) => {
        const name = /^("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|\S+)/.exec(part)?.[1] ?? ''

        return name.replace(/^["`[]|["`\]]$/g, '').replaceAll('""', '"') === column
    }) ?? null
}

const diffTable = (current: TableSchema, desired: TableSchema) => {
    const details: string[] = []
    const added = desired.columns.filter((column) => ! current.columns.some((item) => item.name === column.name))
    const removed = current.columns.filter((column) => ! desired.columns.some((item) => item.name === column.name))
    const changed = desired.columns.filter((column) => {
        const before = current.columns.find((item) => item.name === column.name)

        return before !== undefined && describe(before) !== describe(column)
    })
    const keysChanged = current.foreignKeys.join() !== desired.foreignKeys.join()

    added.forEach((column) => details.push(`add column ${column.name} ${describe(column)}`))
    removed.forEach((column) => details.push(`drop column ${column.name}`))
    changed.forEach((column) => details.push(`change column ${column.name} to ${describe(column)}`))

    if (keysChanged) {
        details.push(`foreign keys: ${desired.foreignKeys.join('; ') || 'none'}`)
    }

    const droppedIndexes = [...current.indexes.entries()].filter(([name, sql]) => desired.indexes.get(name) !== sql)
    const createdIndexes = [...desired.indexes.entries()].filter(([name, sql]) => current.indexes.get(name) !== sql)
    droppedIndexes.filter(([name]) => ! desired.indexes.has(name))
        .forEach(([name]) => details.push(`drop index ${name}`))
    createdIndexes.forEach(([name]) => details.push(`${current.indexes.has(name) ? 'change' : 'add'} index ${name}`))

    const simpleAdd = added.every((column) => {
        const definition = columnDefinition(desired.sql, column.name)

        return column.pk === 0 && column.hidden === 0 && definition !== null && ! /\bunique\b/i.test(definition)
            && (column.notnull === 0 || column.dflt_value !== null)
    })
    const rebuild = changed.length > 0 || keysChanged || ! simpleAdd
    const statements: string[] = []

    if (rebuild && details.length > 0) {
        const temporary = `${desired.name}__strata_new`
        const common = desired.columns.filter((column) => column.hidden === 0
            && current.columns.some((item) => item.name === column.name && item.hidden === 0))
            .map((column) => quote(column.name))
        statements.push(
            'PRAGMA foreign_keys = OFF;',
            `${renamedCreate(desired.sql, temporary)};`,
            `INSERT INTO ${quote(temporary)} (${common.join(', ')}) SELECT ${common.join(', ')} `
                + `FROM ${quote(current.name)};`,
            `DROP TABLE ${quote(current.name)};`,
            `ALTER TABLE ${quote(temporary)} RENAME TO ${quote(desired.name)};`,
            ...[...desired.indexes.values()].map((sql) => `${sql};`),
            'PRAGMA foreign_keys = ON;',
        )
    } else {
        droppedIndexes.forEach(([name]) => statements.push(`DROP INDEX ${quote(name)};`))
        added.forEach((column) => statements.push(`ALTER TABLE ${quote(desired.name)} ADD COLUMN `
            + `${columnDefinition(desired.sql, column.name)};`))
        removed.forEach((column) => statements.push(`ALTER TABLE ${quote(desired.name)} DROP COLUMN `
            + `${quote(column.name)};`))
        createdIndexes.forEach(([, sql]) => statements.push(`${sql};`))
    }

    return {
        details,
        statements,
    }
}

export const diffSchemas = (client: SqliteClient, from: string, to: string): SchemaDiff => {
    const current = readSchema(client.read(from))
    const desired = readSchema(client.read(to))
    const changes: TableChange[] = []
    const statements: string[] = []
    let unchanged = 0

    for (const [name, table] of desired) {
        const existing = current.get(name)

        if (existing === undefined) {
            changes.push({
                table: name,
                kind: 'added',
                details: [`create table with ${table.columns.length} columns`],
            })
            statements.push(`${table.sql};`, ...[...table.indexes.values()].map((sql) => `${sql};`))
            continue
        }

        const diff = diffTable(existing, table)

        if (diff.details.length === 0) {
            unchanged++
            continue
        }

        changes.push({
            table: name,
            kind: 'changed',
            details: diff.details,
        })
        statements.push(...diff.statements)
    }

    for (const name of current.keys()) {
        if (! desired.has(name)) {
            changes.push({
                table: name,
                kind: 'removed',
                details: ['drop table'],
            })
            statements.push(`DROP TABLE ${quote(name)};`)
        }
    }

    return {
        from,
        to,
        changes,
        statements,
        unchanged,
    }
}

const columnsOf = (connection: Connection, schema: string, table: string) => all<ColumnInfo>(connection,
    `PRAGMA ${schema}.table_xinfo(${quote(table)})`).filter((column) => column.hidden === 0)

const keyOf = (columns: ColumnInfo[]): string[] => columns.filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk).map((column) => column.name)

export const diffRows = (client: SqliteClient, savedDatabase: string, currentDatabase: string, table: string,
    limit: number): RowDiff => {
    const connection = openDatabase(client.fileOf(currentDatabase), {
        readonly: true,
        fileMustExist: true,
    })

    try {
        connection.prepare('ATTACH DATABASE ? AS saved').run(client.fileOf(savedDatabase))
        const currentColumns = columnsOf(connection, 'main', table)
        const savedColumns = columnsOf(connection, 'saved', table)
        const primaryKey = keyOf(currentColumns)

        if (primaryKey.length === 0 || primaryKey.join() !== keyOf(savedColumns).join()) {
            throw new InvalidRequestError(`${table} needs the same primary key in both states to compare rows`)
        }

        const columns = currentColumns.map((column) => column.name)
            .filter((column) => savedColumns.some((item) => item.name === column))
        const saved = `saved.${quote(table)}`
        const current = `main.${quote(table)}`
        const join = primaryKey.map((column) => `s.${quote(column)} = c.${quote(column)}`).join(' AND ')
        const missing = (alias: string) => `${alias}.${quote(primaryKey[0])} IS NULL`
        const different = columns.filter((column) => ! primaryKey.includes(column))
            .map((column) => `s.${quote(column)} IS NOT c.${quote(column)}`)
        const changedCondition = different.length === 0 ? '0' : different.join(' OR ')
        const list = (alias: string) => columns.map((column) => `${alias}.${quote(column)}`).join(', ')
        const count = (sql: string) => Number(all<{
            total: number
        }>(connection, sql)[0].total)
        const counts = {
            added: count(`SELECT count(*) AS total FROM ${current} c LEFT JOIN ${saved} s ON ${join} WHERE `
                + missing('s')),
            removed: count(`SELECT count(*) AS total FROM ${saved} s LEFT JOIN ${current} c ON ${join} WHERE `
                + missing('c')),
            changed: count(`SELECT count(*) AS total FROM ${saved} s JOIN ${current} c ON ${join} WHERE `
                + changedCondition),
        }
        const added = all(connection, `SELECT ${list('c')} FROM ${current} c LEFT JOIN ${saved} s ON ${join} `
            + `WHERE ${missing('s')} LIMIT ${limit}`)
        const removed = all(connection, `SELECT ${list('s')} FROM ${saved} s LEFT JOIN ${current} c ON ${join} `
            + `WHERE ${missing('c')} LIMIT ${limit}`)
        const changedRows = all(connection, `SELECT ${columns.map((column) => `s.${quote(column)} AS `
            + `${quote(`s:${column}`)}, c.${quote(column)} AS ${quote(`c:${column}`)}`).join(', ')} FROM ${saved} s `
            + `JOIN ${current} c ON ${join} WHERE ${changedCondition} LIMIT ${limit}`)

        return {
            table,
            primaryKey,
            columns,
            counts,
            added: added.map(normalizeRow),
            removed: removed.map(normalizeRow),
            changed: changedRows.map((raw) => {
                const row = normalizeRow(raw)
                const savedRow: Row = {}
                const currentRow: Row = {}

                for (const column of columns) {
                    savedRow[column] = row[`s:${column}`]
                    currentRow[column] = row[`c:${column}`]
                }

                return {
                    key: Object.fromEntries(primaryKey.map((column) => [column, currentRow[column]])),
                    saved: savedRow,
                    current: currentRow,
                    columns: columns.filter((column) => JSON.stringify(savedRow[column])
                        !== JSON.stringify(currentRow[column])),
                }
            }),
            limit,
        }
    } finally {
        connection.close()
    }
}
