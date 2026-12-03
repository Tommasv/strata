import type { Column, SearchHit } from '../types.js'
import { dataTypes, normalizeRow, readOnly, select, type PgClient } from './client.js'
import { listColumns, listIndexes, listTables } from './introspect.js'
import { tableNameOf } from './browse.js'
import { Placeholders, qualify, quote } from './sql.js'

const textTypes = new Set(['char', 'varchar', 'text', 'enum', 'json', 'uuid'])

const numberTypes = new Set(['smallint', 'int', 'bigint', 'decimal', 'float', 'double'])

const dateTypes = new Set(['date', 'timestamp'])

const searchableColumns = (columns: Column[], term: string, exact: boolean): Column[] => {
    const numeric = /^-?\d+(\.\d+)?$/.test(term)
    const date = /^\d{4}-\d{2}-\d{2}/.test(term)

    return columns.filter((column) => textTypes.has(column.dataType)
        || (exact && numeric && numberTypes.has(column.dataType))
        || (date && dateTypes.has(column.dataType)))
}

export const searchDatabase = async (
    client: PgClient,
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
        const matching = searchableColumns(columns.get(table.name) ?? [], term, exact)

        if (matching.length === 0) {
            continue
        }

        const primaryKey = (indexes.get(table.name) ?? []).find((index) => index.primary)?.columns ?? []
        const shown = [...new Set([...primaryKey, ...matching.map((column) => column.name)])]
        const placeholders = new Placeholders()
        const condition = matching.map((column) => {
            const name = quote(column.name)

            if (dateTypes.has(column.dataType)) {
                return `${name}::text LIKE ${placeholders.add(`${term}%`)}`
            }

            if (! exact && textTypes.has(column.dataType)) {
                return `${name}::text ILIKE ${placeholders.add(`%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`)}`
            }

            return textTypes.has(column.dataType)
                ? `${name}::text = ${placeholders.add(term)}`
                : `${name} = ${placeholders.add(term)}`
        }).join(' OR ')
        const sql = `SELECT ${shown.map(quote).join(', ')} FROM ${qualify(tableNameOf(table))}`
            + ` WHERE ${condition} LIMIT ${perTable + 1}`

        try {
            const rows = await readOnly(client, database, timeoutSeconds,
                (connection) => select(connection, sql, placeholders.values, dataTypes))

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
