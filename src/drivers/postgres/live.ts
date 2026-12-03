import type { LiveQuery, LiveStatus, LiveWatcher, QueryGroup } from '../types.js'
import { select, type PgClient } from './client.js'

type Counter = {
    query: string
    database: string | null
    calls: number
}

type StreamGroup = QueryGroup & {
    times: number[]
}

type Session = {
    startedAt: Date
    stopsAt: Date
    stopTimer: ReturnType<typeof setTimeout>
    sampleTimer: ReturnType<typeof setInterval>
    countTimer: ReturnType<typeof setInterval> | null
    busy: boolean
    seen: Map<number, string>
    queries: LiveQuery[]
    baseline: Map<string, number> | null
    previous: Map<string, number>
    groups: Map<string, QueryGroup>
}

const sampleInterval = 250

const countInterval = 1000

const keptQueries = 5000

export const catalogQuery = new RegExp('(?:pg_catalog|pg_class|pg_namespace|pg_attribute|pg_index|pg_constraint|'
    + 'pg_database|pg_stat_[a-z_]+|pg_settings|information_schema|pg_backend_pid)', 'i')

export const normalizePostgresQuery = (sql: string): string => sql
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\b\d+(\.\d+)?\b/g, '?')
    .replace(/\(\s*\?(\s*,\s*\?)*\s*\)/g, '(?)')
    .replace(/\s+/g, ' ')
    .trim()

const sampledDescription = 'Strata reads pg_stat_activity four times a second while watching, so a query shows up '
    + 'when it runs or is the last one of its connection at that moment. Very short queries between two reads are '
    + 'missed and counts are lower than reality; install pg_stat_statements for exact counts. Nothing is changed on '
    + 'the server.'

const exactDescription = 'Counts and groups come from pg_stat_statements, so they are exact; the stream shows the '
    + 'queries Strata saw in pg_stat_activity four times a second and misses very short ones. Catalog queries are '
    + 'left out. Nothing is changed on the server.'

export const hasStatements = async (client: PgClient): Promise<boolean> => {
    const [row] = await select<{
        present: boolean
    }>(client.pool(client.config.database), 'SELECT to_regclass(\'pg_stat_statements\') IS NOT NULL AS present')

    return row.present
}

const readCounters = async (client: PgClient): Promise<Map<string, Counter>> => {
    const rows = await select<Counter & {
        id: string
    }>(client.pool(client.config.database), `
        SELECT s.queryid::text || ':' || s.dbid || ':' || s.userid AS id, s.query, d.datname AS database,
            s.calls::float8 AS calls
        FROM pg_stat_statements s LEFT JOIN pg_database d ON d.oid = s.dbid
        WHERE s.queryid IS NOT NULL
    `)

    return new Map(rows.filter((row) => ! catalogQuery.test(row.query)).map((row) => [row.id, {
        query: row.query,
        database: row.database,
        calls: Number(row.calls),
    }]))
}

const isoTime = (epoch: number): string => new Date(epoch).toISOString()

const inactive = (description: string): LiveStatus => ({
    active: false,
    startedAt: null,
    stopsAt: null,
    queries: [],
    groups: [],
    truncated: false,
    exact: false,
    description,
})

export const createPostgresLive = (client: PgClient): LiveWatcher => {
    let session: Session | null = null
    let exact: boolean | null = null

    const detect = async (): Promise<boolean> => {
        exact ??= await hasStatements(client).catch(() => false)

        return exact
    }

    const stop = async (): Promise<void> => {
        const current = session

        if (current === null) {
            return
        }

        session = null
        clearTimeout(current.stopTimer)
        clearInterval(current.sampleTimer)

        if (current.countTimer !== null) {
            clearInterval(current.countTimer)
        }
    }

    const sample = async (current: Session): Promise<void> => {
        if (current.busy) {
            return
        }

        current.busy = true

        try {
            const rows = await select<{
                pid: number
                database: string | null
                started: number
                query: string
            }>(client.pool(client.config.database), `
                SELECT pid, datname AS database, extract(epoch FROM query_start)::float8 * 1000 AS started, query
                FROM pg_stat_activity
                WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND query_start >= $1
                    AND query <> '' AND query <> '<insufficient privilege>'
            `, [current.startedAt])

            for (const row of rows) {
                const key = `${row.started}:${row.query}`

                if (client.ownProcesses.has(row.pid) || current.seen.get(row.pid) === key) {
                    continue
                }

                current.seen.set(row.pid, key)
                current.queries.push({
                    time: isoTime(row.started),
                    thread: row.pid,
                    database: row.database,
                    sql: row.query,
                })
            }

            current.queries.sort((a, b) => a.time.localeCompare(b.time))

            if (current.queries.length > keptQueries) {
                current.queries.splice(0, current.queries.length - keptQueries)
            }
        } catch {
            return
        } finally {
            current.busy = false
        }
    }

    const count = async (current: Session): Promise<void> => {
        const counters = await readCounters(client).catch(() => null)

        if (counters === null || current.baseline === null) {
            return
        }

        const now = new Date().toISOString()

        for (const [id, counter] of counters) {
            const before = current.previous.get(id) ?? current.baseline.get(id) ?? 0
            const delta = counter.calls - before
            current.previous.set(id, counter.calls)

            if (delta <= 0) {
                continue
            }

            const group = current.groups.get(id) ?? {
                pattern: counter.query.replace(/\s+/g, ' ').trim(),
                count: 0,
                sample: counter.query,
                database: counter.database,
                firstSeen: now,
                lastSeen: now,
                repeatedInBurst: false,
            }
            group.count = counter.calls - (current.baseline.get(id) ?? 0)
            group.lastSeen = now
            group.repeatedInBurst ||= delta >= 10
            current.groups.set(id, group)
        }
    }

    const groupsFromStream = (queries: LiveQuery[]): QueryGroup[] => {
        const groups = new Map<string, StreamGroup>()

        for (const query of queries) {
            const pattern = normalizePostgresQuery(query.sql)
            const group = groups.get(pattern) ?? {
                pattern,
                count: 0,
                sample: query.sql,
                database: query.database,
                firstSeen: query.time,
                lastSeen: query.time,
                repeatedInBurst: false,
                times: [],
            }
            group.count++
            group.lastSeen = query.time
            group.times.push(new Date(query.time).getTime())
            groups.set(pattern, group)
        }

        return [...groups.values()].map(({
            times,
            ...group
        }) => ({
            ...group,
            repeatedInBurst: times.some((time, index) => index >= 9 && time - times[index - 9] <= 1000),
        }))
    }

    return {
        startNotice: 'Strata reads pg_stat_activity (and pg_stat_statements when it is installed) for 10 minutes. '
            + 'Nothing is changed on the server.',
        start: async (minutes) => {
            const duration = Math.min(Math.max(minutes, 1), 30) * 60000

            if (session !== null) {
                clearTimeout(session.stopTimer)
                session.stopsAt = new Date(Date.now() + duration)
                session.stopTimer = setTimeout(() => void stop(), duration)

                return
            }

            const withCounts = await detect()
            const baseline = withCounts ? await readCounters(client) : null
            const current: Session = {
                startedAt: new Date(),
                stopsAt: new Date(Date.now() + duration),
                stopTimer: setTimeout(() => void stop(), duration),
                sampleTimer: setInterval(() => void sample(current), sampleInterval),
                countTimer: null,
                busy: false,
                seen: new Map(),
                queries: [],
                baseline: baseline === null ? null : new Map([...baseline].map(([id, item]) => [id, item.calls])),
                previous: new Map(),
                groups: new Map(),
            }

            if (baseline !== null) {
                current.countTimer = setInterval(() => void count(current), countInterval)
            }

            session = current
        },
        stop,
        status: async (database, limit) => {
            const withCounts = await detect()
            const description = withCounts ? exactDescription : sampledDescription
            const current = session

            if (current === null) {
                return inactive(description)
            }

            if (current.baseline !== null) {
                await count(current)
            }

            const queries = current.queries.filter((query) => database === null || query.database === database)
            const groups = current.baseline === null
                ? groupsFromStream(queries)
                : [...current.groups.values()].filter((group) => database === null || group.database === database)

            return {
                active: true,
                startedAt: current.startedAt.toISOString(),
                stopsAt: current.stopsAt.toISOString(),
                queries: queries.slice(-limit).reverse(),
                groups: groups.sort((a, b) => b.count - a.count).slice(0, 100),
                truncated: queries.length > limit,
                exact: current.baseline !== null,
                description,
            }
        },
    }
}
