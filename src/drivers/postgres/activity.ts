import type { Session } from '../engine.js'
import { ConflictError } from '../errors.js'
import { select, type PgClient } from './client.js'

export const otherSessions = async (client: PgClient, database: string): Promise<Session[]> => {
    const rows = await select<{
        pid: number
        user: string | null
        host: string | null
        application: string | null
        state: string | null
        seconds: number | null
    }>(client.pool(client.config.database), `
        SELECT pid, usename AS user, coalesce(host(client_addr), 'local socket') AS host,
            application_name AS application, state,
            extract(epoch FROM now() - coalesce(state_change, backend_start))::float8 AS seconds
        FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
        ORDER BY backend_start
    `, [database])

    return rows.filter((row) => ! client.ownProcesses.has(row.pid)).map((row) => ({
        id: row.pid,
        user: row.user ?? '',
        host: row.host ?? '',
        command: row.application === null || row.application === '' ? 'client' : row.application,
        time: Math.round(row.seconds ?? 0),
        state: row.state,
    }))
}

export const assertNoSessions = async (client: PgClient, databases: string[], action: string): Promise<void> => {
    for (const database of databases) {
        await client.release(database)
    }

    for (const database of databases) {
        const sessions = await otherSessions(client, database)

        if (sessions.length > 0) {
            const shown = sessions.slice(0, 3).map((session) => `${session.command} (${session.user}@${session.host}, `
                + `pid ${session.id})`).join(', ')

            throw new ConflictError(`${action} needs ${database} without other connections, but ${sessions.length} `
                + `${sessions.length === 1 ? 'is' : 'are'} open: ${shown}${sessions.length > 3 ? ', …' : ''}. `
                + 'PostgreSQL copies, renames and drops a database only when nobody is connected to it; '
                + 'stop the application or close the connections and try again.')
        }
    }
}

export const isBusyDatabaseError = (error: unknown): boolean => (error as {
    code?: string
}).code === '55006'
