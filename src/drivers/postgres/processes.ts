import { InvalidRequestError } from '../errors.js'
import type { ServerProcess } from '../types.js'
import { select, type PgClient } from './client.js'

type ProcessRow = {
    pid: number
    user: string | null
    host: string | null
    database: string | null
    application: string | null
    state: string | null
    wait_type: string | null
    wait_event: string | null
    seconds: number | null
    transaction_seconds: number | null
    query: string | null
    blocked_by: number[]
    own: boolean
}

export const listProcesses = async (client: PgClient): Promise<ServerProcess[]> => {
    const rows = await select<ProcessRow>(client.pool(client.config.database), `
        SELECT pid, usename AS user, coalesce(host(client_addr), 'local socket') AS host, datname AS database,
            application_name AS application, state, wait_event_type AS wait_type, wait_event,
            extract(epoch FROM now() - CASE WHEN state = 'active' THEN query_start ELSE
                coalesce(state_change, backend_start) END)::float8 AS seconds,
            extract(epoch FROM now() - xact_start)::float8 AS transaction_seconds,
            nullif(query, '') AS query, pg_blocking_pids(pid) AS blocked_by, pid = pg_backend_pid() AS own
        FROM pg_stat_activity
        WHERE backend_type = 'client backend'
        ORDER BY backend_start
    `)

    return rows.map((row) => ({
        id: row.pid,
        user: row.user ?? '',
        host: row.host ?? '',
        database: row.database,
        command: row.application === null || row.application === '' ? 'client' : row.application,
        state: row.state,
        seconds: Math.round(row.seconds ?? 0),
        query: row.query,
        transactionSeconds: row.transaction_seconds === null ? null : Math.round(row.transaction_seconds),
        waiting: row.wait_type === 'Lock' ? `${row.wait_event ?? 'lock'} lock` : null,
        blockedBy: row.blocked_by,
        blockersGuessed: false,
        own: row.own || client.ownProcesses.has(row.pid),
    }))
}

export const killProcess = async (client: PgClient, id: number, connection: boolean): Promise<void> => {
    const [row] = await select<{
        done: boolean
    }>(client.pool(client.config.database),
        `SELECT ${connection ? 'pg_terminate_backend' : 'pg_cancel_backend'}($1) AS done`, [id])

    if (! row.done) {
        throw new InvalidRequestError(`Process ${id} is gone or belongs to a user Strata may not signal`)
    }
}
