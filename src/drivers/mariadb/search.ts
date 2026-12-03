import { qualified, quoteIdentifier } from '../../sql.js'
import type { Column, SearchHit } from '../types.js'
import { normalizeRow, select, withConnection, withTimeout, type Client } from './client.js'
import { listColumns, listIndexes, listTables } from './introspect.js'

export type { SearchHit }

const textTypes = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set', 'json'])

const numberTypes = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'float', 'double'])

const searchableColumns = (columns: Column[], term: string, exact: boolean): Column[] => {
    const numeric = /^-?\d+(\.\d+)?$/.test(term)
    const date = /^\d{4}-\d{2}-\d{2}/.test(term)

    return columns.filter((column) => textTypes.has(column.dataType)
        || (exact && numeric && numberTypes.has(column.dataType))
        || (date && ['date', 'datetime', 'timestamp'].includes(column.dataType)))
}

export const searchDatabase = async (
    client: Client,
    database: string,
    term: string,
    exact: boolean,
    timeoutSeconds: number,
): Promise<SearchHit[]> => {
    const tables = (await listTables(client, database)).filter((table) => table.type === 'table')
    const columns = await listColumns(client, database)
    const indexes = await listIndexes(client, database)
    const hits: SearchHit[] = []
    const perTable = 20

    for (const table of tables) {
        const tableColumns = columns.get(table.name) ?? []
        const matching = searchableColumns(tableColumns, term, exact)

        if (matching.length === 0) {
            continue
        }

        const primaryKey = (indexes.get(table.name) ?? []).find((index) => index.primary)?.columns ?? []
        const shown = [...new Set([...primaryKey, ...matching.map((column) => column.name)])]
        const condition = matching.map((column) => {
            const name = quoteIdentifier(column.name)

            if (! exact && textTypes.has(column.dataType)) {
                return `${name} LIKE ?`
            }

            if (['date', 'datetime', 'timestamp'].includes(column.dataType)) {
                return `CAST(${name} AS CHAR) LIKE ?`
            }

            return `${name} = ?`
        }).join(' OR ')
        const values = matching.map((column) => {
            if (! exact && textTypes.has(column.dataType)) {
                return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
            }

            if (['date', 'datetime', 'timestamp'].includes(column.dataType)) {
                return `${term}%`
            }

            return term
        })
        const sql = `SELECT ${shown.map(quoteIdentifier).join(', ')} FROM ${qualified(database, table.name)}`
            + ` WHERE ${condition} LIMIT ${perTable + 1}`

        try {
            const rows = await withConnection(client, (connection) => withTimeout(
                connection,
                timeoutSeconds,
                () => select<Record<string, unknown>>(connection, sql, values),
            ))

            if (rows.length > 0) {
                hits.push({
                    table: table.name,
                    columns: shown,
                    primaryKey,
                    rows: rows.slice(0, perTable).map(normalizeRow),
                    limited: rows.length > perTable,
                    error: null,
                })
            }
        } catch (error) {
            hits.push({
                table: table.name,
                columns: shown,
                primaryKey,
                rows: [],
                limited: false,
                error: (error as Error).message,
            })
        }
    }

    return hits
}
