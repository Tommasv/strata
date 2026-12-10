import type pg from 'pg'
import { AccessError, ConfirmationRequired, writeBlockReason } from '../../access.js'
import { parseStatement } from '../../parse.js'
import { codeOf, codeVariants, firstKeyword, isReadStatement } from '../../sql.js'
import { BlockedStatementError, type StatementPlan } from '../mariadb/query.js'
import type { QueryResult, RunRequest } from '../types.js'
import {
    dataTypes,
    normalizeRow,
    setStatementTimeout,
    singleStatement,
    withConnection,
    type PgClient,
    type PoolClient,
} from './client.js'
import { splitPostgresStatements } from './sql.js'

const blockedKeywords = new Set(['GRANT', 'REVOKE', 'COPY', 'LOAD', 'CHECKPOINT', 'SECURITY', 'REASSIGN'])

const serverLevel = new RegExp([
    '^alter\\s+system\\b',
    '^(create|alter|drop)\\s+(role|user|group|tablespace|subscription|publication|server|user\\s+mapping)\\b',
    '^set\\s+(session\\s+|local\\s+)?(role|session\\s+authorization)\\b',
    '^reset\\s+(role|session\\s+authorization)\\b',
].join('|'), 'i')

const serverFunctions = new RegExp('\\b(' + [
    'pg_terminate_backend',
    'pg_cancel_backend',
    'pg_reload_conf',
    'pg_rotate_logfile',
    'pg_promote',
    'pg_switch_wal',
    'pg_read_\\w+',
    'pg_ls_\\w+',
    'pg_stat_file',
    'pg_file_\\w+',
    'pg_create_restore_point',
    'pg_backup_start',
    'pg_backup_stop',
    'pg_\\w*replication_slot\\w*',
    'pg_advisory\\w*',
    'pg_try_advisory\\w*',
    'pg_stat_reset\\w*',
    'pg_stat_statements_reset',
    'pg_logical_\\w+',
    'pg_replication_origin_\\w+',
    'pg_wal_replay_\\w+',
    'pg_log_backend_memory_contexts',
    'pg_notify',
    'pg_background_\\w+',
    'lo_\\w+',
    'dblink\\w*',
    'set_config',
    'query_to_xml\\w*',
    'cursor_to_xml\\w*',
    'ts_stat',
    'ts_rewrite',
].join('|') + ')\\s*\\(', 'i')

const databaseStatement = /^(create|drop|alter)\s+database\s+(if\s+(not\s+)?exists\s+)?("(?:[^"]|"")+"|[^\s;"]+)/i

const dangerousKeywords = new Set(['DROP', 'TRUNCATE', 'DO'])

const unquote = (name: string): string => name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name

const hasWhere = (sql: string): boolean | null => {
    const ast = parseStatement(sql, 'postgres')

    return ast === null ? null : ast.where !== null && ast.where !== undefined
}

export const planPostgresStatement = (sql: string, currentDatabase: string): StatementPlan => {
    const clean = codeOf(sql, 'postgres', {
        backslashEscapes: false,
        identifiers: 'keep',
    })
    const keyword = firstKeyword(clean)

    if (codeVariants(sql, 'postgres', 'keep').some((code) => /\bu&"/i.test(code))) {
        throw new BlockedStatementError('Unicode-escaped identifiers (U&"…") are not allowed here')
    }

    if (codeVariants(sql, 'postgres', 'unquote').some((code) => serverFunctions.test(code))) {
        throw new BlockedStatementError(
            'Functions that act on the server, files, other sessions or run SQL from text are not allowed here',
        )
    }

    if (isReadStatement(sql, 'postgres')) {
        return {
            sql,
            read: true,
            databases: [],
            risk: 'none',
            note: null,
        }
    }

    if (blockedKeywords.has(keyword) || serverLevel.test(clean)) {
        throw new BlockedStatementError(`${keyword} statements are not allowed here; use the server tools`)
    }

    const databaseMatch = databaseStatement.exec(clean)

    if (databaseMatch !== null) {
        const name = unquote(databaseMatch[4])

        return {
            sql,
            read: false,
            databases: [name],
            risk: 'dangerous',
            note: `${databaseMatch[1].toUpperCase()} DATABASE ${name}`,
        }
    }

    let risk: StatementPlan['risk'] = dangerousKeywords.has(keyword) ? 'dangerous' : 'write'
    let note: string | null = keyword === 'DO' ? 'DO runs code that cannot be checked in advance' : null

    if ((keyword === 'UPDATE' || keyword === 'DELETE') && hasWhere(clean) === false) {
        risk = 'dangerous'
        note = `${keyword} without WHERE changes every row`
    }

    return {
        sql,
        read: false,
        databases: [currentDatabase],
        risk,
        note,
    }
}

export const planPostgresBatch = (client: PgClient, request: RunRequest): StatementPlan[] => {
    const statements = splitPostgresStatements(request.sql)

    if (statements.length === 0) {
        throw new BlockedStatementError('Nothing to run')
    }

    const plans = statements.map((statement) => planPostgresStatement(statement, request.database))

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

export const errorMessage = (error: unknown): string => {
    const failure = error as Error & {
        detail?: string
        hint?: string
    }

    return [failure.message, failure.detail, failure.hint].filter((part) => part !== undefined && part !== '')
        .join(' — ')
}

const runOne = async (
    connection: PoolClient,
    sql: string,
    limit: number,
    single: boolean,
): Promise<QueryResult> => {
    const started = performance.now()

    try {
        const result = await connection.query({
            text: sql,
            types: dataTypes,
            ...single ? singleStatement : {},
        }) as pg.QueryResult<Record<string, unknown>>
        const hasRows = result.fields.length > 0
        const rows = hasRows ? result.rows : []

        return {
            statement: sql,
            columns: result.fields.map((field) => field.name),
            rows: rows.slice(0, limit).map(normalizeRow),
            rowCount: rows.length,
            truncated: rows.length > limit,
            affectedRows: hasRows ? null : result.rowCount,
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
            error: errorMessage(error),
        }
    }
}

export const runPostgresBatch = async (
    client: PgClient,
    request: RunRequest,
    timeoutSeconds: number,
    rowLimit: number,
): Promise<QueryResult[]> => {
    const plans = planPostgresBatch(client, request)
    const readOnly = plans.every((plan) => plan.read)

    return withConnection(client, request.database, async (connection) => {
        const results: QueryResult[] = []
        const execute = async () => {
            for (const plan of plans) {
                const result = await runOne(connection, plan.sql, rowLimit, readOnly)
                results.push(result)

                if (result.error !== null) {
                    break
                }
            }

            return results
        }

        if (! readOnly) {
            try {
                return await execute()
            } finally {
                await connection.query('ROLLBACK').catch(() => undefined)
                await connection.query('DISCARD ALL').catch(() => undefined)
            }
        }

        await connection.query('BEGIN TRANSACTION READ ONLY')

        try {
            await setStatementTimeout(connection, timeoutSeconds)

            return await execute()
        } finally {
            await connection.query('ROLLBACK')
        }
    })
}
