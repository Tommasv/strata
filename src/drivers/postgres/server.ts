import { numeric, postgresMetrics } from '../serverStatus.js'
import type { ServerStatus, ServerVariable, StatusValue } from '../types.js'
import { select, type PgClient } from './client.js'

const counters = ['numbackends', 'xact_commit', 'xact_rollback', 'blks_read', 'blks_hit', 'tup_returned',
    'tup_fetched', 'tup_inserted', 'tup_updated', 'tup_deleted', 'conflicts', 'temp_files', 'temp_bytes', 'deadlocks']

const text = (value: unknown): string => value === null || value === undefined
    ? ''
    : value instanceof Date ? value.toISOString() : String(value)

const sources: Record<string, string> = {
    override: 'automatic',
    'configuration file': 'config file',
    'environment variable': 'environment',
    client: 'this session',
    session: 'this session',
}

const unchanged = ['default', 'override', 'client', 'session']

export const serverVariables = async (client: PgClient): Promise<ServerVariable[]> => (await select<{
    name: string
    value: string | null
    category: string
    description: string | null
    source: string
}>(client.pool(client.config.database), `
    SELECT name, current_setting(name, true) AS value, category, short_desc AS description, source
    FROM pg_settings
    ORDER BY category, name
`)).map((row) => ({
    name: row.name,
    value: row.value ?? '',
    category: row.category,
    description: row.description,
    source: sources[row.source] ?? row.source,
    defaultValue: null,
    changed: ! unchanged.includes(row.source),
}))

export const serverStatus = async (client: PgClient): Promise<ServerStatus> => {
    const pool = client.pool(client.config.database)
    const [[totals], [times], connections, [writer], settings] = await Promise.all([
        select<Record<string, string | null>>(pool, `SELECT ${counters.map((name) => `sum(${name})::text AS ${name}`)
            .join(', ')} FROM pg_stat_database`),
        select<{
            uptime: number
            stats: number
        }>(pool, `
            SELECT extract(epoch FROM now() - pg_postmaster_start_time())::float8 AS uptime,
                extract(epoch FROM now() - coalesce(
                    (SELECT max(stats_reset) FROM pg_stat_database), pg_postmaster_start_time()
                ))::float8 AS stats
        `),
        select<{
            name: string
            value: string
        }>(pool, `
            SELECT coalesce(state, 'unknown') AS name, count(*)::text AS value
            FROM pg_stat_activity
            WHERE backend_type = 'client backend'
            GROUP BY 1
            ORDER BY 1
        `),
        select<Record<string, unknown>>(pool, 'SELECT * FROM pg_stat_bgwriter'),
        select<{
            name: string
            value: string
        }>(pool, `
            SELECT name, setting AS value FROM pg_settings WHERE name IN ('max_connections', 'shared_buffers')
        `),
    ])
    const totalRows = counters.map((name) => ({
        name,
        value: totals[name] ?? '0',
    }))
    const group = (name: string, rows: Array<{
        name: string
        value: unknown
    }>): StatusValue[] => rows.map((row) => ({
        name: row.name,
        value: text(row.value),
        group: name,
    }))

    return {
        metrics: postgresMetrics(numeric(totalRows), numeric(settings), Math.round(times.uptime),
            Math.round(times.stats), connections.reduce((sum, row) => sum + Number(row.value), 0)),
        values: [
            ...group('All databases', totalRows),
            ...group('Client connections', connections),
            ...group('Background writer', Object.entries(writer ?? {}).map(([name, value]) => ({
                name,
                value,
            }))),
        ],
    }
}
