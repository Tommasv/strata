import { escape } from 'mysql2'
import { qualified, quoteIdentifier } from '../../sql.js'
import {
    planReplace,
    replaceTargets,
    runReplacePlan,
    type ReplaceDialect,
    type ReplacePlan,
    type ReplaceRequest,
} from '../replace.js'
import { select, withConnection, withTimeout, type Client } from './client.js'
import { listColumns, listTables } from './introspect.js'

const likeEscape = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const dialect = (database: string): ReplaceDialect => ({
    table: (table) => qualified(database, table.name),
    column: quoteIdentifier,
    contains: (column, term) => `${column} LIKE BINARY ${escape(`%${likeEscape(term)}%`)}`,
    serialized: (column) => ['a:%:{%', 's:%:"%', 'O:%:"%'].map((pattern) => `${column} LIKE BINARY '${pattern}'`)
        .join(' OR '),
    replace: (column, term, replacement) => `REPLACE(${column}, ${escape(term)}, ${escape(replacement)})`,
})

const plan = async (client: Client, database: string, request: ReplaceRequest, timeoutSeconds: number):
    Promise<ReplacePlan> => planReplace(dialect(database), replaceTargets(await listTables(client, database),
    await listColumns(client, database), request.tables), request, (sql) => withConnection(client,
    (connection) => withTimeout(connection, timeoutSeconds, async () => (await select<Record<string, unknown>>(
        connection, sql))[0])))

export const previewReplace = plan

export const runReplace = async (client: Client, database: string, request: ReplaceRequest,
    timeoutSeconds: number): Promise<ReplacePlan> => runReplacePlan(await plan(client, database, request,
    timeoutSeconds), (statements) => withConnection(client, async (connection) => {
    await connection.beginTransaction()

    try {
        const changed: number[] = []

        for (const statement of statements) {
            const [result] = await connection.query(statement)
            changed.push((result as {
                affectedRows: number
            }).affectedRows)
        }

        await connection.commit()

        return changed
    } catch (error) {
        await connection.rollback()
        throw error
    }
}))
