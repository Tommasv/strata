import { escape } from 'mysql2'
import { metaTable } from '../../access.js'
import { quoteIdentifier } from '../../sql.js'
import { select, type Client } from './client.js'
import { foreignKeyRows } from './introspect.js'
import type { SchemaDiff, TableChange } from '../types.js'

export type { SchemaDiff, TableChange }

type ColumnInfo = {
    name: string
    position: number
    definition: string
}

type IndexInfo = {
    name: string
    unique: boolean
    type: string
    parts: string
}

type ForeignKeyInfo = {
    name: string
    definition: string
}

type TableInfo = {
    name: string
    createSql: string
    options: string
    columns: ColumnInfo[]
    indexes: IndexInfo[]
    foreignKeys: ForeignKeyInfo[]
}

type ColumnRow = {
    TABLE_NAME: string
    COLUMN_NAME: string
    ORDINAL_POSITION: number
    COLUMN_TYPE: string
    IS_NULLABLE: string
    COLUMN_DEFAULT: string | null
    EXTRA: string
    COLLATION_NAME: string | null
    COLUMN_COMMENT: string
    IS_GENERATED: string
    GENERATION_EXPRESSION: string | null
}

const columnDefinition = (row: ColumnRow, tableCollation: string | null): string => {
    const parts = [row.COLUMN_TYPE]

    if (row.COLLATION_NAME !== null && row.COLLATION_NAME !== tableCollation) {
        parts.push(`COLLATE ${row.COLLATION_NAME}`)
    }

    if (row.IS_GENERATED === 'ALWAYS') {
        const storage = /STORED/i.test(row.EXTRA) ? 'STORED' : 'VIRTUAL'
        parts.push(`GENERATED ALWAYS AS (${row.GENERATION_EXPRESSION}) ${storage}`)
    } else {
        parts.push(row.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL')

        if (row.COLUMN_DEFAULT !== null && ! (row.COLUMN_DEFAULT === 'NULL' && row.IS_NULLABLE !== 'YES')) {
            parts.push(`DEFAULT ${row.COLUMN_DEFAULT}`)
        }

        const extra = row.EXTRA.replace(/DEFAULT_GENERATED/i, '').trim()

        if (extra !== '') {
            parts.push(extra.replace(/on update/i, 'ON UPDATE'))
        }
    }

    if (row.COLUMN_COMMENT !== '') {
        parts.push(`COMMENT ${escape(row.COLUMN_COMMENT)}`)
    }

    return parts.join(' ')
}

const referentialClause = (event: string, action: string): string =>
    action === 'RESTRICT' || action === 'NO ACTION' ? '' : ` ON ${event} ${action}`

const readSchema = async (client: Client, database: string): Promise<Map<string, TableInfo>> => {
    const tables = await select<{
        name: string
        collation: string | null
        engine: string | null
        comment: string
    }>(client, `
        SELECT TABLE_NAME AS name, TABLE_COLLATION AS collation, ENGINE AS engine, TABLE_COMMENT AS comment
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME <> ?
    `, [database, metaTable])
    const columns = await select<ColumnRow>(client, `
        SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA,
            COLLATION_NAME, COLUMN_COMMENT, IS_GENERATED, GENERATION_EXPRESSION
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION
    `, [database])
    const indexes = await select<{
        table: string
        name: string
        nonUnique: number
        type: string
        column: string
        subPart: number | null
    }>(client, `
        SELECT TABLE_NAME AS \`table\`, INDEX_NAME AS name, NON_UNIQUE AS nonUnique, INDEX_TYPE AS type,
            COLUMN_NAME AS \`column\`, SUB_PART AS subPart
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
    `, [database])
    const keys = (await foreignKeyRows(client, database)).map((row) => ({
        table: row.TABLE_NAME,
        name: row.CONSTRAINT_NAME,
        column: row.COLUMN_NAME,
        refSchema: row.REFERENCED_TABLE_SCHEMA,
        refTable: row.REFERENCED_TABLE_NAME,
        refColumn: row.REFERENCED_COLUMN_NAME,
        onUpdate: row.UPDATE_RULE,
        onDelete: row.DELETE_RULE,
    }))
    const result = new Map<string, TableInfo>()

    for (const table of tables) {
        const [create] = await select<Record<string, string>>(
            client,
            `SHOW CREATE TABLE ${quoteIdentifier(database)}.${quoteIdentifier(table.name)}`,
        )
        const groupedIndexes = new Map<string, IndexInfo>()

        for (const row of indexes.filter((item) => item.table === table.name)) {
            const part = `${quoteIdentifier(row.column)}${row.subPart === null ? '' : `(${row.subPart})`}`
            const existing = groupedIndexes.get(row.name)

            if (existing === undefined) {
                groupedIndexes.set(row.name, {
                    name: row.name,
                    unique: Number(row.nonUnique) === 0,
                    type: row.type,
                    parts: part,
                })
            } else {
                existing.parts += `, ${part}`
            }
        }

        const groupedKeys = new Map<string, {
            columns: string[]
            refSchema: string
            refTable: string
            refColumns: string[]
            onUpdate: string
            onDelete: string
        }>()

        for (const row of keys.filter((item) => item.table === table.name)) {
            const key = groupedKeys.get(row.name) ?? {
                columns: [],
                refSchema: row.refSchema,
                refTable: row.refTable,
                refColumns: [],
                onUpdate: row.onUpdate,
                onDelete: row.onDelete,
            }
            key.columns.push(row.column)
            key.refColumns.push(row.refColumn)
            groupedKeys.set(row.name, key)
        }

        result.set(table.name, {
            name: table.name,
            createSql: create['Create Table'].replace(/ AUTO_INCREMENT=\d+/, ''),
            options: `${table.engine} ${table.collation} ${table.comment}`,
            columns: columns.filter((row) => row.TABLE_NAME === table.name).map((row) => ({
                name: row.COLUMN_NAME,
                position: row.ORDINAL_POSITION,
                definition: columnDefinition(row, table.collation),
            })),
            indexes: [...groupedIndexes.values()],
            foreignKeys: [...groupedKeys.entries()].map(([name, key]) => ({
                name,
                definition: `FOREIGN KEY (${key.columns.map(quoteIdentifier).join(', ')}) REFERENCES `
                    + `${key.refSchema === database ? '' : `${quoteIdentifier(key.refSchema)}.`}`
                    + `${quoteIdentifier(key.refTable)} (${key.refColumns.map(quoteIdentifier).join(', ')})`
                    + referentialClause('DELETE', key.onDelete) + referentialClause('UPDATE', key.onUpdate),
            })),
        })
    }

    return result
}

const indexDefinition = (index: IndexInfo): string => {
    if (index.name === 'PRIMARY') {
        return `PRIMARY KEY (${index.parts})`
    }

    const kind = index.type === 'FULLTEXT' ? 'FULLTEXT INDEX' : index.type === 'SPATIAL' ? 'SPATIAL INDEX'
        : index.unique ? 'UNIQUE INDEX' : 'INDEX'

    return `${kind} ${quoteIdentifier(index.name)} (${index.parts})`
}

const dropIndex = (index: IndexInfo): string => index.name === 'PRIMARY'
    ? 'DROP PRIMARY KEY'
    : `DROP INDEX ${quoteIdentifier(index.name)}`

const diffTable = (current: TableInfo, desired: TableInfo): {
    details: string[]
    alter: string[]
    dropKeys: string[]
    addKeys: string[]
} => {
    const details: string[] = []
    const alter: string[] = []
    const dropKeys: string[] = []
    const addKeys: string[] = []
    const currentColumns = new Map(current.columns.map((column) => [column.name, column]))
    const desiredColumns = new Map(desired.columns.map((column) => [column.name, column]))
    const currentKeys = new Map(current.foreignKeys.map((key) => [key.name, key]))
    const desiredKeys = new Map(desired.foreignKeys.map((key) => [key.name, key]))

    for (const key of current.foreignKeys) {
        const wanted = desiredKeys.get(key.name)

        if (wanted === undefined || wanted.definition !== key.definition) {
            dropKeys.push(`DROP FOREIGN KEY ${quoteIdentifier(key.name)}`)
            details.push(`${wanted === undefined ? 'drop' : 'change'} foreign key ${key.name}`)
        }
    }

    const currentIndexes = new Map(current.indexes.map((index) => [index.name, index]))
    const desiredIndexes = new Map(desired.indexes.map((index) => [index.name, index]))

    for (const index of current.indexes) {
        const wanted = desiredIndexes.get(index.name)

        if (wanted === undefined || indexDefinition(wanted) !== indexDefinition(index)) {
            alter.push(dropIndex(index))
            details.push(`${wanted === undefined ? 'drop' : 'change'} index ${index.name}`)
        }
    }

    for (const column of current.columns) {
        if (! desiredColumns.has(column.name)) {
            alter.push(`DROP COLUMN ${quoteIdentifier(column.name)}`)
            details.push(`drop column ${column.name}`)
        }
    }

    desired.columns.forEach((column, index) => {
        const position = index === 0 ? 'FIRST' : `AFTER ${quoteIdentifier(desired.columns[index - 1].name)}`
        const existing = currentColumns.get(column.name)

        if (existing === undefined) {
            alter.push(`ADD COLUMN ${quoteIdentifier(column.name)} ${column.definition} ${position}`)
            details.push(`add column ${column.name}`)

            return
        }

        const currentOrder = current.columns.filter((item) => desiredColumns.has(item.name)).map((item) => item.name)
        const desiredOrder = desired.columns.filter((item) => currentColumns.has(item.name)).map((item) => item.name)
        const moved = currentOrder.indexOf(column.name) !== desiredOrder.indexOf(column.name)

        if (existing.definition !== column.definition || moved) {
            alter.push(`MODIFY COLUMN ${quoteIdentifier(column.name)} ${column.definition} ${position}`)
            details.push(existing.definition !== column.definition
                ? `change column ${column.name}: ${existing.definition} → ${column.definition}`
                : `move column ${column.name}`)
        }
    })

    for (const index of desired.indexes) {
        const existing = currentIndexes.get(index.name)

        if (existing === undefined || indexDefinition(existing) !== indexDefinition(index)) {
            alter.push(`ADD ${indexDefinition(index)}`)

            if (existing === undefined) {
                details.push(`add index ${index.name}`)
            }
        }
    }

    for (const key of desired.foreignKeys) {
        const existing = currentKeys.get(key.name)

        if (existing === undefined || existing.definition !== key.definition) {
            addKeys.push(`ADD CONSTRAINT ${quoteIdentifier(key.name)} ${key.definition}`)

            if (existing === undefined) {
                details.push(`add foreign key ${key.name}`)
            }
        }
    }

    if (current.options !== desired.options) {
        details.push('table options differ (engine, collation or comment)')
    }

    return {
        details,
        alter,
        dropKeys,
        addKeys,
    }
}

export const diffSchemas = async (client: Client, from: string, to: string): Promise<SchemaDiff> => {
    const current = await readSchema(client, from)
    const desired = await readSchema(client, to)
    const changes: TableChange[] = []
    const dropKeys: string[] = []
    const body: string[] = []
    const addKeys: string[] = []
    let unchanged = 0

    for (const [name, table] of [...desired].sort(([a], [b]) => a.localeCompare(b))) {
        const existing = current.get(name)

        if (existing === undefined) {
            changes.push({
                table: name,
                kind: 'added',
                details: [`create table with ${table.columns.length} columns`],
            })
            body.push(`${table.createSql};`)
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
        const target = quoteIdentifier(name)

        if (diff.dropKeys.length > 0) {
            dropKeys.push(`ALTER TABLE ${target}\n    ${diff.dropKeys.join(',\n    ')};`)
        }

        if (diff.alter.length > 0) {
            body.push(`ALTER TABLE ${target}\n    ${diff.alter.join(',\n    ')};`)
        }

        if (diff.addKeys.length > 0) {
            addKeys.push(`ALTER TABLE ${target}\n    ${diff.addKeys.join(',\n    ')};`)
        }
    }

    for (const name of [...current.keys()].sort()) {
        if (! desired.has(name)) {
            changes.push({
                table: name,
                kind: 'removed',
                details: ['drop table'],
            })
            body.push(`DROP TABLE ${quoteIdentifier(name)};`)
        }
    }

    const statements = [...dropKeys, ...body, ...addKeys]

    return {
        from,
        to,
        changes,
        statements: statements.length === 0 ? [] : ['SET FOREIGN_KEY_CHECKS = 0;', ...statements,
            'SET FOREIGN_KEY_CHECKS = 1;'],
        unchanged,
    }
}
