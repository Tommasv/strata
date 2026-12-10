import type { FieldPacket, ResultSetHeader } from 'mysql2'
import type { PoolConnection } from 'mysql2/promise'
import { parseStatement, tableReferences } from '../../parse.js'
import { AccessError, ConfirmationRequired, writeBlockReason } from '../../access.js'
import { codeOf, firstKeyword, isReadStatement, splitStatements } from '../../sql.js'
import type { QueryResult, RunRequest } from '../types.js'
import {
    coreOf,
    normalizeRow,
    useDatabase,
    withConnection,
    withReadOnlyTransaction,
    withTimeout,
    type Client,
} from './client.js'

export type StatementPlan = {
    sql: string
    read: boolean
    databases: string[]
    risk: 'none' | 'write' | 'dangerous'
    note: string | null
}

const blockedKeywords = new Set([
    'USE',
    'GRANT',
    'REVOKE',
    'KILL',
    'SHUTDOWN',
    'FLUSH',
    'INSTALL',
    'UNINSTALL',
    'RESET',
    'PURGE',
    'CHANGE',
    'START',
    'STOP',
    'LOCK',
    'UNLOCK',
    'LOAD',
    'BACKUP',
])

const serverLevel = /^(create|drop|alter|rename)\s+user\b|^set\s+(global|password|@@global)\b|^set\s+default\s+role\b/i

const databaseStatement = /^(create|drop|alter)\s+(database|schema)\s+(if\s+(not\s+)?exists\s+)?`?([^`\s;]+)`?/i

const dangerousKeywords = new Set(['DROP', 'TRUNCATE'])

const qualifier = '((?:`(?:[^`]|``)+`|\\w+)\\s*\\.)'

const objectTargets = [
    new RegExp([
        '\\b(?:table|view|procedure|function|trigger|event|sequence|package(?:\\s+body)?|call|handler|into|update|to)',
        `\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?${qualifier}`,
    ].join(''), 'gi'),
    new RegExp([
        '^create\\s+(?:or\\s+replace\\s+)?(?:unique\\s+|fulltext\\s+|spatial\\s+)?index\\b',
        `[\\s\\S]*?\\bon\\s+${qualifier}`,
    ].join(''), 'gi'),
]

const targetDatabases = (code: string): string[] => objectTargets.flatMap((pattern) => [...code.matchAll(pattern)])
    .map((match) => match[1].replace(/\s*\.$/, ''))
    .map((name) => name.startsWith('`') ? name.slice(1, -1).replaceAll('``', '`') : name)

const hasWhere = (sql: string): boolean | null => {
    const ast = parseStatement(sql)

    return ast === null ? null : ast.where !== null && ast.where !== undefined
}

export class BlockedStatementError extends Error {
    readonly statusCode = 403
}

export const planStatement = (sql: string, currentDatabase: string): StatementPlan => {
    const clean = codeOf(sql, 'mariadb', {
        backslashEscapes: true,
        identifiers: 'keep',
    })
    const keyword = firstKeyword(clean)

    if (isReadStatement(sql)) {
        return {
            sql,
            read: true,
            databases: [],
            risk: 'none',
            note: null,
        }
    }

    if (blockedKeywords.has(keyword) || serverLevel.test(clean)) {
        throw new BlockedStatementError(
            `${keyword} statements are not allowed here; pick the database in the sidebar and use the server tools`,
        )
    }

    const databaseMatch = databaseStatement.exec(clean)

    if (databaseMatch !== null) {
        return {
            sql,
            read: false,
            databases: [databaseMatch[5]],
            risk: 'dangerous',
            note: `${databaseMatch[1].toUpperCase()} DATABASE ${databaseMatch[5]}`,
        }
    }

    const tables = tableReferences(clean)

    if (tables === null) {
        return {
            sql,
            read: false,
            databases: [...new Set([currentDatabase, ...targetDatabases(clean)])],
            risk: 'dangerous',
            note: 'The statement could not be parsed, so its target is assumed to be the current database',
        }
    }

    const written = tables.filter((entry) => entry.operation !== 'select')
    const databases = [...new Set([...(written.length === 0 ? [{
        operation: keyword.toLowerCase(),
        database: null,
    }] : written).map((entry) => entry.database ?? currentDatabase), ...targetDatabases(clean)])]
    let risk: StatementPlan['risk'] = dangerousKeywords.has(keyword) ? 'dangerous' : 'write'
    let note: string | null = null

    if ((keyword === 'UPDATE' || keyword === 'DELETE') && hasWhere(clean) === false) {
        risk = 'dangerous'
        note = `${keyword} without WHERE changes every row`
    }

    return {
        sql,
        read: false,
        databases,
        risk,
        note,
    }
}

export type { RunRequest }

export const planBatch = (client: Client, request: RunRequest): StatementPlan[] => {
    const statements = splitStatements(request.sql)

    if (statements.length === 0) {
        throw new BlockedStatementError('Nothing to run')
    }

    const plans = statements.map((statement) => planStatement(statement, request.database))

    for (const plan of plans) {
        for (const database of plan.databases) {
            const reason = writeBlockReason(client.config, database)

            if (reason !== null) {
                throw new AccessError(reason)
            }
        }
    }

    if (plans.some((plan) => plan.risk === 'dangerous') && request.confirmText !== request.database) {
        const notes = plans.map((plan) => plan.note).filter((note) => note !== null)

        throw new ConfirmationRequired(
            `Destructive statement${notes.length > 0 ? `: ${notes.join('; ')}` : ''}`,
            'typed',
            request.database,
        )
    }

    if (plans.some((plan) => ! plan.read) && ! request.confirmed && request.confirmText !== request.database) {
        throw new ConfirmationRequired(
            `The batch changes data or schema in ${[...new Set(plans.flatMap((plan) => plan.databases))].join(', ')}`,
            'click',
            null,
        )
    }

    return plans
}

const runOne = (connection: PoolConnection, sql: string, limit: number): Promise<QueryResult> => {
    const started = performance.now()

    return new Promise((resolve) => {
        const rows: Record<string, unknown>[] = []
        let columns: string[] = []
        let rowCount = 0
        let header: ResultSetHeader | null = null
        let resultSets = 0

        coreOf(connection).query(sql)
            .on('fields', (fields: FieldPacket[] | undefined) => {
                if (fields === undefined) {
                    return
                }

                resultSets++

                if (resultSets === 1) {
                    columns = fields.map((field) => field.name)
                }
            })
            .on('result', (row: Record<string, unknown> | ResultSetHeader) => {
                if ('affectedRows' in row && row.constructor.name === 'ResultSetHeader') {
                    header ??= row as ResultSetHeader

                    return
                }

                if (resultSets !== 1) {
                    return
                }

                rowCount++

                if (rows.length < limit) {
                    rows.push(row as Record<string, unknown>)
                }
            })
            .on('error', (error: Error) => {
                resolve({
                    statement: sql,
                    columns,
                    rows: rows.map(normalizeRow),
                    rowCount,
                    truncated: rowCount > rows.length,
                    affectedRows: null,
                    insertId: null,
                    durationMs: Math.round(performance.now() - started),
                    error: error.message,
                })
            })
            .on('end', () => {
                const finished = header as ResultSetHeader | null

                resolve({
                    statement: sql,
                    columns,
                    rows: rows.map(normalizeRow),
                    rowCount,
                    truncated: rowCount > rows.length,
                    affectedRows: resultSets === 0 && finished !== null ? finished.affectedRows : null,
                    insertId: finished !== null && finished.insertId > 0 ? finished.insertId : null,
                    durationMs: Math.round(performance.now() - started),
                    error: null,
                })
            })
    })
}

export const runBatch = async (
    client: Client,
    request: RunRequest,
    timeoutSeconds: number,
    rowLimit: number,
): Promise<QueryResult[]> => {
    const plans = planBatch(client, request)
    const readOnly = plans.every((plan) => plan.read)

    return withConnection(client, async (connection) => {
        await useDatabase(connection, request.database)
        const results: QueryResult[] = []
        const execute = async () => {
            for (const plan of plans) {
                const result = await runOne(connection, plan.sql, rowLimit)
                results.push(result)

                if (result.error !== null) {
                    break
                }
            }

            return results
        }

        if (! readOnly) {
            return execute()
        }

        return withTimeout(connection, timeoutSeconds, () => withReadOnlyTransaction(connection, execute))
    })
}
