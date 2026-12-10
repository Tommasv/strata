import { AccessError, ConfirmationRequired, writeBlockReason } from '../../access.js'
import { parseStatement } from '../../parse.js'
import { codeOf, codeVariants, firstKeyword, isReadStatement } from '../../sql.js'
import { BlockedStatementError, type StatementPlan } from '../mariadb/query.js'
import { normalizeRow } from '../postgres/client.js'
import type { QueryResult, RunRequest } from '../types.js'
import type { Connection, SqliteClient } from './client.js'
import { splitSqliteStatements, stripSqliteComments } from './sql.js'

const blocked = /^(attach|detach)\b|\bload_extension\s*\(|^vacuum\b[\s\S]*\binto\b|^pragma\s+writable_schema\b/i

const dangerousKeywords = new Set(['DROP'])

const isReadPragma = (sql: string): boolean => /^pragma\s+[\w.]+\s*(\([^)]*\))?\s*$/i.test(sql)
    && ! /^pragma\s+(main\.)?(optimize|incremental_vacuum|wal_checkpoint|shrink_memory)\b/i.test(sql)

const hasWhere = (sql: string): boolean | null => {
    const ast = parseStatement(sql, 'sqlite')

    return ast === null ? null : ast.where !== null && ast.where !== undefined
}

const planSqliteStatement = (sql: string, database: string): StatementPlan => {
    const clean = codeOf(sql, 'sqlite', {
        backslashEscapes: false,
        identifiers: 'keep',
    })
    const keyword = firstKeyword(clean)

    if (codeVariants(sql, 'sqlite', 'unquote').some((code) => blocked.test(code))) {
        throw new BlockedStatementError('ATTACH, DETACH, VACUUM INTO, extensions and writable_schema are not '
            + 'allowed here')
    }

    if (isReadStatement(sql, 'sqlite') || isReadPragma(clean)) {
        return {
            sql,
            read: true,
            databases: [],
            risk: 'none',
            note: null,
        }
    }

    let risk: StatementPlan['risk'] = dangerousKeywords.has(keyword) ? 'dangerous' : 'write'
    let note: string | null = null

    if ((keyword === 'UPDATE' || keyword === 'DELETE') && hasWhere(clean) === false) {
        risk = 'dangerous'
        note = `${keyword} without WHERE changes every row`
    }

    return {
        sql,
        read: false,
        databases: [database],
        risk,
        note,
    }
}

const planSqliteBatch = (client: SqliteClient, request: RunRequest): StatementPlan[] => {
    const statements = splitSqliteStatements(request.sql)

    if (statements.length === 0) {
        throw new BlockedStatementError('Nothing to run')
    }

    const plans = statements.map((statement) => planSqliteStatement(statement, request.database))

    if (plans.some((plan) => ! plan.read)) {
        const reason = writeBlockReason(client.config, request.database)

        if (reason !== null) {
            throw new AccessError(reason)
        }
    }

    if (plans.some((plan) => plan.risk === 'dangerous') && request.confirmText !== request.database) {
        const notes = plans.map((plan) => plan.note).filter((note) => note !== null)

        throw new ConfirmationRequired(`Destructive statement${notes.length > 0 ? `: ${notes.join('; ')}` : ''}`,
            'typed', request.database)
    }

    if (plans.some((plan) => ! plan.read) && ! request.confirmed && request.confirmText !== request.database) {
        throw new ConfirmationRequired(`The batch changes data or schema in ${request.database}`, 'click', null)
    }

    return plans
}

const runOne = (connection: Connection, sql: string, limit: number): QueryResult => {
    const started = performance.now()

    try {
        const statement = connection.prepare(sql)

        if (! statement.reader) {
            const info = statement.run()

            return {
                statement: sql,
                columns: [],
                rows: [],
                rowCount: 0,
                truncated: false,
                affectedRows: info.changes,
                insertId: info.changes > 0 && /^\s*insert\b/i.test(stripSqliteComments(sql))
                    ? Number(info.lastInsertRowid)
                    : null,
                durationMs: Math.round(performance.now() - started),
                error: null,
            }
        }

        const rows: Array<Record<string, unknown>> = []
        let count = 0

        for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
            if (count < limit) {
                rows.push(row)
            }

            count++
        }

        return {
            statement: sql,
            columns: statement.columns().map((column) => column.name),
            rows: rows.map(normalizeRow),
            rowCount: count,
            truncated: count > limit,
            affectedRows: null,
            insertId: null,
            durationMs: Math.round(performance.now() - started),
            error: null,
        }
    } catch (error) {
        return {
            statement: sql,
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            affectedRows: null,
            insertId: null,
            durationMs: Math.round(performance.now() - started),
            error: (error as Error).message,
        }
    }
}

export const runSqliteBatch = (client: SqliteClient, request: RunRequest, rowLimit: number): QueryResult[] => {
    const plans = planSqliteBatch(client, request)
    const connection = plans.every((plan) => plan.read) ? client.read(request.database) : client.open(request.database)
    const results: QueryResult[] = []

    for (const plan of plans) {
        const result = runOne(connection, plan.sql, rowLimit)
        results.push(result)

        if (result.error !== null) {
            break
        }
    }

    return results
}
