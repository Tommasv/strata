import {
    planReplace,
    replaceTargets,
    runReplacePlan,
    type ReplaceDialect,
    type ReplacePlan,
    type ReplaceRequest,
} from '../replace.js'
import { tableNameOf } from './browse.js'
import { inTransaction, readOnly, withConnection, type PgClient } from './client.js'
import { listColumns, listTables } from './introspect.js'
import { literal, qualify, quote } from './sql.js'

const dialect: ReplaceDialect = {
    table: (table) => qualify(tableNameOf(table)),
    column: quote,
    contains: (column, term) => `strpos(${column}, ${literal(term)}) > 0`,
    serialized: (column) => ['a:%:{%', 's:%:"%', 'O:%:"%'].map((pattern) => `${column} LIKE '${pattern}'`)
        .join(' OR '),
    replace: (column, term, replacement) => `replace(${column}, ${literal(term)}, ${literal(replacement)})`,
}

export const previewReplace = async (client: PgClient, database: string, request: ReplaceRequest,
    timeoutSeconds: number): Promise<ReplacePlan> => planReplace(dialect, replaceTargets(
    await listTables(client, database), await listColumns(client, database), request.tables), request,
(sql) => readOnly(client, database, timeoutSeconds, async (connection) => (await connection.query(sql)).rows[0]))

export const runReplace = async (client: PgClient, database: string, request: ReplaceRequest,
    timeoutSeconds: number): Promise<ReplacePlan> => runReplacePlan(await previewReplace(client, database, request,
    timeoutSeconds), (statements) => withConnection(client, database, (connection) => inTransaction(connection,
    'BEGIN', async () => {
        const changed: number[] = []

        for (const statement of statements) {
            changed.push((await connection.query(statement)).rowCount ?? 0)
        }

        return changed
    })))
