import { qualified, quoteIdentifier } from '../../sql.js'
import type { ChangedRow, Row, RowDiff } from '../types.js'
import { normalizeRow, select, type Client } from './client.js'
import { InvalidRequestError } from './browse.js'

export type { ChangedRow, RowDiff }

const columnsOf = async (client: Client, database: string, table: string): Promise<string[]> =>
    (await select<{
        name: string
    }>(client, `
        SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND IS_GENERATED = 'NEVER' ORDER BY ORDINAL_POSITION
    `, [database, table])).map((row) => row.name)

const primaryKeyOf = async (client: Client, database: string, table: string): Promise<string[]> =>
    (await select<{
        name: string
    }>(client, `
        SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX
    `, [database, table])).map((row) => row.name)

export const diffRows = async (
    client: Client,
    savedDatabase: string,
    currentDatabase: string,
    table: string,
    limit: number,
): Promise<RowDiff> => {
    const primaryKey = await primaryKeyOf(client, currentDatabase, table)
    const savedKey = await primaryKeyOf(client, savedDatabase, table)

    if (primaryKey.length === 0 || primaryKey.join() !== savedKey.join()) {
        throw new InvalidRequestError(`${table} needs the same primary key in both states to compare rows`)
    }

    const savedColumns = await columnsOf(client, savedDatabase, table)
    const columns = (await columnsOf(client, currentDatabase, table)).filter((column) => savedColumns.includes(column))
    const saved = qualified(savedDatabase, table)
    const current = qualified(currentDatabase, table)
    const join = primaryKey.map((column) => `s.${quoteIdentifier(column)} = c.${quoteIdentifier(column)}`).join(' AND ')
    const missing = (alias: string) => `${alias}.${quoteIdentifier(primaryKey[0])} IS NULL`
    const different = columns.filter((column) => ! primaryKey.includes(column))
        .map((column) => `NOT (s.${quoteIdentifier(column)} <=> c.${quoteIdentifier(column)})`)
    const changedCondition = different.length === 0 ? 'FALSE' : different.join(' OR ')
    const list = (alias: string) => columns.map((column) => `${alias}.${quoteIdentifier(column)}`).join(', ')
    const count = async (sql: string) => Number((await select<{
        total: string
    }>(client, sql))[0].total)

    const counts = {
        added: await count(`SELECT COUNT(*) AS total FROM ${current} c LEFT JOIN ${saved} s ON ${join}
            WHERE ${missing('s')}`),
        removed: await count(`SELECT COUNT(*) AS total FROM ${saved} s LEFT JOIN ${current} c ON ${join}
            WHERE ${missing('c')}`),
        changed: await count(`SELECT COUNT(*) AS total FROM ${saved} s JOIN ${current} c ON ${join}
            WHERE ${changedCondition}`),
    }
    const added = await select<Record<string, unknown>>(client, `SELECT ${list('c')} FROM ${current} c
        LEFT JOIN ${saved} s ON ${join} WHERE ${missing('s')} LIMIT ${limit}`)
    const removed = await select<Record<string, unknown>>(client, `SELECT ${list('s')} FROM ${saved} s
        LEFT JOIN ${current} c ON ${join} WHERE ${missing('c')} LIMIT ${limit}`)
    const changedRows = await select<Record<string, unknown>>(client, `SELECT ${columns.map((column) =>
        `s.${quoteIdentifier(column)} AS ${quoteIdentifier(`s:${column}`)}, c.${quoteIdentifier(column)} AS `
        + quoteIdentifier(`c:${column}`)).join(', ')} FROM ${saved} s JOIN ${current} c ON ${join}
        WHERE ${changedCondition} LIMIT ${limit}`)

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
}
