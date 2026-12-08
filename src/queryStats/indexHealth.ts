import { select, type Client } from '../drivers/mariadb/client.js'
import type { IndexUsage } from '../drivers/mariadb/indexUsage.js'
import { usageKey } from '../drivers/mariadb/indexUsage.js'
import type { Index } from '../drivers/types.js'

export type RedundantIndex = {
    table: string
    index: string
    columns: string[]
    coveredBy: string
    coveredColumns: string[]
    exact: boolean
    bytes: number | null
    drop: string
}

export type UnusedIndex = {
    table: string
    index: string
    columns: string[]
    bytes: number | null
    reads: number | null
    foreignKey: string | null
    drop: string | null
}

export type IndexHealth = {
    redundant: RedundantIndex[]
    unused: UnusedIndex[]
    basis: string[]
    since: string | null
}

const quote = (name: string): string => `\`${name.replace(/`/g, '``')}\``

const dropOf = (table: string, index: string): string =>
    `ALTER TABLE ${quote(table)} DROP INDEX ${quote(index)}, ALGORITHM=INSTANT;`

const partsOf = (index: Index): string[] => index.columns.map((column, position) =>
    `${column.toLowerCase()}(${index.subParts[position] ?? ''})`)

const isPrefix = (shorter: string[], longer: string[]): boolean =>
    shorter.length <= longer.length && shorter.every((part, position) => part === longer[position])

export const findRedundant = (tables: Map<string, Index[]>, bytes: Map<string, number>): RedundantIndex[] => {
    const result: RedundantIndex[] = []

    for (const [table, indexes] of tables) {
        const btree = indexes.filter((index) => index.type === 'BTREE')

        for (const index of btree) {
            if (index.primary) {
                continue
            }

            const parts = partsOf(index)
            const cover = btree.find((other) => {
                if (other === index || ! isPrefix(parts, partsOf(other))) {
                    return false
                }

                const exact = parts.length === other.columns.length

                if (index.unique && ! (exact && other.unique)) {
                    return false
                }

                if (! exact) {
                    return true
                }

                if (other.primary || (other.unique && ! index.unique)) {
                    return true
                }

                return other.unique === index.unique && btree.indexOf(other) < btree.indexOf(index)
            })

            if (cover === undefined) {
                continue
            }

            result.push({
                table,
                index: index.name,
                columns: index.columns,
                coveredBy: cover.name,
                coveredColumns: cover.columns,
                exact: parts.length === cover.columns.length,
                bytes: bytes.get(usageKey(table, index.name)) ?? null,
                drop: dropOf(table, index.name),
            })
        }
    }

    return result
}

export const findUnused = (input: {
    tables: Map<string, Index[]>
    bytes: Map<string, number>
    usedKeys: Set<string>
    usage: IndexUsage | null
    foreignKeys: Map<string, string>
}): UnusedIndex[] => {
    const result: UnusedIndex[] = []

    for (const [table, indexes] of input.tables) {
        for (const index of indexes) {
            const key = usageKey(table, index.name)
            const reads = input.usage?.indexes.get(key)?.reads ?? (input.usage?.sources.length ? 0 : null)

            if (index.primary || index.unique || input.usedKeys.has(index.name.toLowerCase())
                || (reads !== null && reads > 0)) {
                continue
            }

            const foreignKey = input.foreignKeys.get(key) ?? null
            result.push({
                table,
                index: index.name,
                columns: index.columns,
                bytes: input.bytes.get(key) ?? null,
                reads,
                foreignKey,
                drop: foreignKey === null ? dropOf(table, index.name) : null,
            })
        }
    }

    return result.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
}

export const readIndexBytes = async (client: Client, database: string): Promise<Map<string, number>> => {
    const rows = await select<{
        tableName: string
        indexName: string
        bytes: number
    }>(client, `
        SELECT table_name AS tableName, index_name AS indexName, stat_value * @@innodb_page_size AS bytes
        FROM mysql.innodb_index_stats WHERE database_name = ? AND stat_name = 'size'
    `, [database]).catch(() => [])

    return new Map(rows.map((row) => [usageKey(row.tableName, row.indexName), Number(row.bytes)]))
}

export const readForeignKeyIndexes = async (
    client: Client,
    database: string,
    tables: Map<string, Index[]>,
): Promise<Map<string, string>> => {
    const rows = await select<{
        tableName: string
        name: string
        columnName: string
    }>(client, `
        SELECT TABLE_NAME AS tableName, CONSTRAINT_NAME AS name, COLUMN_NAME AS columnName
        FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
    `, [database])
    const keys = new Map<string, {
        table: string
        name: string
        columns: string[]
    }>()

    for (const row of rows) {
        const key = `${row.tableName}\u0000${row.name}`
        const item = keys.get(key) ?? {
            table: row.tableName,
            name: row.name,
            columns: [],
        }
        item.columns.push(row.columnName.toLowerCase())
        keys.set(key, item)
    }

    const result = new Map<string, string>()

    for (const foreignKey of keys.values()) {
        const indexes = tables.get(foreignKey.table) ?? []
        const backing = indexes.filter((index) =>
            isPrefix(foreignKey.columns, index.columns.map((column) => column.toLowerCase())))

        if (backing.length === 1) {
            result.set(usageKey(foreignKey.table, backing[0].name), foreignKey.name)
        }
    }

    return result
}
