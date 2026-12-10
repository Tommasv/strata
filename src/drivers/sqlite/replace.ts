import {
    planReplace,
    replaceTargets,
    runReplacePlan,
    type ReplaceDialect,
    type ReplacePlan,
    type ReplaceRequest,
} from '../replace.js'
import { all, inTransaction, type SqliteClient } from './client.js'
import { listColumns, listTables } from './introspect.js'
import { literal, quote } from './sql.js'

const dialect: ReplaceDialect = {
    table: (table) => quote(table.name),
    column: quote,
    contains: (column, term) => `instr(${column}, ${literal(term)}) > 0`,
    serialized: (column) => ['a:*:{*', 's:*:"*', 'O:*:"*'].map((pattern) => `${column} GLOB '${pattern}'`)
        .join(' OR '),
    replace: (column, term, replacement) => `replace(${column}, ${literal(term)}, ${literal(replacement)})`,
}

export const previewReplace = (client: SqliteClient, database: string, request: ReplaceRequest):
    Promise<ReplacePlan> => planReplace(dialect, replaceTargets(listTables(client, database),
    listColumns(client, database), request.tables), request, async (sql) => all(client.read(database), sql)[0])

export const runReplace = async (client: SqliteClient, database: string, request: ReplaceRequest):
    Promise<ReplacePlan> => {
    const connection = client.open(database)

    return runReplacePlan(await previewReplace(client, database, request), async (statements) =>
        inTransaction(connection, () => statements.map((statement) => connection.prepare(statement).run().changes)))
}
