import { createSlowGroups } from '../../slowlog.js'
import type { SlowGroup, SlowLogStatus, SlowLogWatcher, SlowRecording } from '../types.js'
import { select, type PgClient } from './client.js'
import { catalogQuery, hasStatements, normalizePostgresQuery } from './live.js'

type Counter = {
    id: string
    query: string
    database: string | null
    calls: number
    total: number
    max: number
    rows: number
}

type Session = {
    stopsAt: Date
    thresholdMs: number
    timer: ReturnType<typeof setTimeout>
    baseline: Map<string, Counter>
}

const description = 'Reads pg_stat_statements, groups the statements by shape and sorts them by the total time they '
    + 'took since the statistics were last reset. Measuring remembers the current numbers and shows only what runs '
    + 'from then on; nothing is changed on the server.'

const missingNotice = 'pg_stat_statements is not available in this database. Add it to shared_preload_libraries, '
    + 'restart the server and run CREATE EXTENSION pg_stat_statements, or open a log written with '
    + 'log_min_duration_statement on the Log file tab.'

const readCounters = async (client: PgClient): Promise<Counter[]> => (await select<Counter>(
    client.pool(client.config.database), `
        SELECT s.queryid::text || ':' || s.dbid || ':' || s.userid AS id, s.query, d.datname AS database,
            s.calls::float8 AS calls, s.total_exec_time::float8 AS total, s.max_exec_time::float8 AS max,
            s.rows::float8 AS rows
        FROM pg_stat_statements s LEFT JOIN pg_database d ON d.oid = s.dbid
        WHERE s.queryid IS NOT NULL AND s.calls > 0
    `,
)).filter((row) => ! catalogQuery.test(row.query))

const readGroups = async (client: PgClient, current: Session | null): Promise<{
    total: number
    groups: SlowGroup[]
}> => {
    const groups = createSlowGroups(normalizePostgresQuery)
    const baseline = current?.baseline ?? new Map<string, Counter>()

    for (const counter of await readCounters(client)) {
        const before = baseline.get(counter.id)
        const calls = Number(counter.calls) - Number(before?.calls ?? 0)
        const total = Number(counter.total) - Number(before?.total ?? 0)

        if (calls <= 0 || total / calls < (current?.thresholdMs ?? 0)) {
            continue
        }

        groups.add({
            time: null,
            database: counter.database,
            calls,
            totalMs: total,
            maxMs: Number(counter.max),
            rowsExamined: null,
            rowsSent: Number(counter.rows) - Number(before?.rows ?? 0),
            sql: counter.query,
        })
    }

    return {
        total: groups.total(),
        groups: groups.result(),
    }
}

export const createPostgresSlowLog = (client: PgClient): SlowLogWatcher => {
    let session: Session | null = null
    let last: SlowRecording | null = null

    const stop = async (): Promise<void> => {
        const current = session

        if (current === null) {
            return
        }

        session = null
        clearTimeout(current.timer)
        const recorded = await readGroups(client, current).catch(() => null)
        last = recorded === null
            ? null
            : {
                ...recorded,
                thresholdMs: current.thresholdMs,
                finishedAt: new Date().toISOString(),
            }
    }

    const status = async (): Promise<SlowLogStatus> => {
        const base = {
            recording: session !== null,
            canRecord: true,
            stopsAt: session?.stopsAt.toISOString() ?? null,
            description,
        }

        if (session === null && last !== null) {
            return {
                ...base,
                ...last,
                available: true,
                notice: null,
            }
        }

        if (! await hasStatements(client).catch(() => false)) {
            return {
                ...base,
                available: false,
                canRecord: false,
                finishedAt: null,
                thresholdMs: null,
                total: 0,
                groups: [],
                notice: missingNotice,
            }
        }

        return {
            ...base,
            ...await readGroups(client, session),
            available: true,
            finishedAt: null,
            thresholdMs: session?.thresholdMs ?? null,
            notice: null,
        }
    }

    return {
        startNotice: null,
        start: async (minutes, thresholdMs) => {
            const duration = Math.min(Math.max(minutes, 1), 60) * 60000
            const baseline = session?.baseline ?? new Map((await readCounters(client)).map((row) => [row.id, row]))

            if (session !== null) {
                clearTimeout(session.timer)
            }

            last = null
            session = {
                stopsAt: new Date(Date.now() + duration),
                thresholdMs: Math.min(Math.max(thresholdMs, 0), 60000),
                timer: setTimeout(() => void stop(), duration),
                baseline,
            }
        },
        stop,
        status,
    }
}
