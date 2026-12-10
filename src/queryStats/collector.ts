import { createHash } from 'node:crypto'
import { isConnectionWritable } from '../access.js'
import { InvalidRequestError } from '../drivers/errors.js'
import {
    select,
    useDatabase,
    withConnection,
    withReadOnlyTransaction,
    withTimeout,
    type Client,
} from '../drivers/mariadb/client.js'
import { normalizeQuery } from '../drivers/mariadb/live.js'
import type { QueryStatsStore, ServerState, StatsDelta } from './store.js'

export type CollectSource = ServerState['source']

export type CollectStatus = {
    enabled: boolean
    thresholdMs: number | null
    enabledAt: string | null
    source: CollectSource | null
    lastHarvestAt: string | null
    error: string | null
    overflow: boolean
    canEnable: boolean
    notice: string
    collectedFrom: string | null
    collectedTo: string | null
}

type SlowSettings = {
    slowLog: boolean
    generalLog: boolean
    longQueryTime: number
    logOutput: string
}

type DigestRow = {
    database: string
    digest: string
    text: string
    calls: number
    timer: number
    maxTimer: number
    examined: number
    sent: number
}

const bucketMinutes = 5

const tickMs = 10000

const harvestEveryMs = 60000

const overflowShownMs = 10 * 60000

const keptDays = 30

const maxRows = 50000

const explainPerHarvest = 10

export const slowLogNotice = 'This server has no performance_schema statement digests, so Strata turns on the slow '
    + 'query log of the whole server with your threshold (log_output TABLE) and reads it every minute. Queries of '
    + 'other databases are logged too but not kept. The settings are switched back when the last database stops '
    + 'collecting. Measured on a test server with 60 000 short queries a second: collecting queries slower than 10 ms '
    + 'cost under 1 % of throughput, collecting every query about 9 %.'

const digestNotice = 'Strata reads the statement digests of performance_schema every minute; nothing on the server '
    + 'is changed.'

const flag = (value: unknown): boolean => String(value) === '1' || String(value).toUpperCase() === 'ON'

export const bucketOf = (time: Date): string => {
    const at = new Date(time)
    at.setUTCSeconds(0, 0)
    at.setUTCMinutes(at.getUTCMinutes() - at.getUTCMinutes() % bucketMinutes)

    return at.toISOString()
}

export const splitBucket = (time: Date, markers: Array<{
    at: string
}>): string => {
    const base = bucketOf(time)
    const moment = time.toISOString()
    const marker = markers.filter((item) => item.at <= moment && item.at > base)
        .sort((left, right) => right.at.localeCompare(left.at))[0]

    return marker?.at ?? base
}

export const hashOf = (pattern: string): string => createHash('sha1').update(pattern).digest('hex').slice(0, 20)

export const explainable = (sql: string): boolean => /^\s*(\(\s*)*(select|with)\b/i.test(sql)
    && ! /\binto\s+(outfile|dumpfile|@)/i.test(sql) && ! /\bfor\s+update\b/i.test(sql)

export const fillPlaceholders = (sql: string): string => sql
    .replace(/\b(limit|offset)\s+\?(\s*,\s*\?)?/gi, (_match, word: string, more: string | undefined) =>
        `${word} 10${more === undefined ? '' : ', 10'}`)
    .replace(/\?/g, '\'1\'')

const readSlowSettings = async (client: Client): Promise<SlowSettings> => {
    const [row] = await select<{
        slowLog: unknown
        generalLog: unknown
        longQueryTime: unknown
        logOutput: string
    }>(client, 'SELECT @@global.slow_query_log AS slowLog, @@global.general_log AS generalLog, '
        + '@@global.long_query_time AS longQueryTime, @@global.log_output AS logOutput')

    return {
        slowLog: flag(row.slowLog),
        generalLog: flag(row.generalLog),
        longQueryTime: Number(row.longQueryTime),
        logOutput: row.logOutput,
    }
}

export const detectSource = async (client: Client): Promise<CollectSource> => {
    const [settings] = await select<{
        performanceSchema: unknown
    }>(client, 'SELECT @@global.performance_schema AS performanceSchema')

    if (! flag(settings.performanceSchema)) {
        return 'slow-log'
    }

    const consumers = await select<{
        enabled: string
    }>(client, 'SELECT ENABLED AS enabled FROM performance_schema.setup_consumers WHERE NAME = \'statements_digest\'')

    return consumers[0]?.enabled === 'YES' ? 'performance_schema' : 'slow-log'
}

export const createQueryCollector = (deps: {
    stats: QueryStatsStore
    clients: () => Map<string, Client>
    recording: (connectionId: string) => Promise<boolean>
}) => {
    const { stats } = deps
    const snapshots = new Map<string, Map<string, DigestRow>>()
    const running = new Map<string, Promise<void>>()
    let timer: ReturnType<typeof setInterval> | null = null

    const thresholdOf = (connectionId: string): number =>
        Math.min(...stats.collected(connectionId).map((item) => item.thresholdMs))

    const applySlowLog = async (client: Client, thresholdMs: number): Promise<void> => {
        const now = await readSlowSettings(client)
        const outputs = new Set(now.logOutput.split(',').filter((item) => item !== 'NONE'))
        outputs.add('TABLE')
        await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',')])
        await client.pool.query('SET GLOBAL long_query_time = ?', [thresholdMs / 1000])

        if (! now.slowLog) {
            await client.pool.query('SET GLOBAL slow_query_log = ON')
        }
    }

    const restoreSlowLog = async (client: Client, previous: SlowSettings): Promise<void> => {
        await client.pool.query(`SET GLOBAL slow_query_log = ${previous.slowLog ? 'ON' : 'OFF'}`)
        await client.pool.query('SET GLOBAL long_query_time = ?', [previous.longQueryTime])
        const now = await readSlowSettings(client)
        const outputs = new Set(now.logOutput.split(','))

        if (! previous.logOutput.split(',').includes('TABLE') && ! now.slowLog && ! now.generalLog) {
            outputs.delete('TABLE')
        }

        await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',') || 'NONE'])

        if (! previous.slowLog) {
            await client.pool.query('TRUNCATE TABLE mysql.slow_log')
        }
    }

    const readSlowLog = async (
        connectionId: string,
        client: Client,
        databases: string[],
        cursor: number,
    ): Promise<{
        deltas: StatsDelta[]
        cursor: number
        complete: boolean
    }> => {
        const rows = await select<{
            at: string
            database: string
            ms: number
            sent: number
            examined: number
            sql: string | Buffer
            thread: number
        }>(client, `
            SELECT UNIX_TIMESTAMP(start_time) AS at, db AS \`database\`, TIME_TO_SEC(query_time) * 1000 AS ms,
                rows_sent AS sent, rows_examined AS examined, sql_text AS \`sql\`, thread_id AS thread
            FROM mysql.slow_log
            WHERE start_time > FROM_UNIXTIME(?) AND db IN (?)
            ORDER BY start_time
            LIMIT ${maxRows}
        `, [cursor, databases])
        const deltas = new Map<string, StatsDelta>()
        const markers = new Map(databases.map((database) => [database, stats.markers(connectionId, database)]))
        let last = cursor

        for (const row of rows) {
            const at = Number(row.at)
            last = Math.max(last, at)
            const sql = Buffer.isBuffer(row.sql) ? row.sql.toString('utf8') : String(row.sql)

            if (client.threadIds.has(Number(row.thread)) || /^\s*(use|set timestamp|set names)\b/i.test(sql)) {
                continue
            }

            const pattern = normalizeQuery(sql)
            const hash = hashOf(pattern)
            const bucket = splitBucket(new Date(at * 1000), markers.get(row.database) ?? [])
            const key = `${row.database}\u0000${hash}\u0000${bucket}`
            const ms = Number(row.ms)
            const delta = deltas.get(key) ?? {
                database: row.database,
                hash,
                pattern,
                sample: sql.slice(0, 20000),
                bucket,
                calls: 0,
                totalMs: 0,
                maxMs: 0,
                rowsExamined: 0,
                rowsSent: 0,
                seenAt: new Date(at * 1000).toISOString(),
            }

            if (ms > delta.maxMs) {
                delta.sample = sql.slice(0, 20000)
                delta.maxMs = ms
            }

            delta.calls++
            delta.totalMs += ms
            delta.rowsExamined = (delta.rowsExamined ?? 0) + Number(row.examined)
            delta.rowsSent = (delta.rowsSent ?? 0) + Number(row.sent)
            delta.seenAt = new Date(at * 1000).toISOString()
            deltas.set(key, delta)
        }

        return {
            deltas: [...deltas.values()],
            cursor: last,
            complete: rows.length < maxRows,
        }
    }

    const readDigests = async (connectionId: string, client: Client, databases: string[]): Promise<StatsDelta[]> => {
        const rows = await select<DigestRow>(client, `
            SELECT SCHEMA_NAME AS \`database\`, DIGEST AS digest, DIGEST_TEXT AS text, COUNT_STAR AS calls,
                SUM_TIMER_WAIT AS timer, MAX_TIMER_WAIT AS maxTimer, SUM_ROWS_EXAMINED AS examined,
                SUM_ROWS_SENT AS sent
            FROM performance_schema.events_statements_summary_by_digest
            WHERE SCHEMA_NAME IN (?) AND DIGEST_TEXT IS NOT NULL
        `, [databases])
        const previous = snapshots.get(connectionId)
        const current = new Map(rows.map((row) => [`${row.database}\u0000${row.digest}`, {
            ...row,
            calls: Number(row.calls),
            timer: Number(row.timer),
            maxTimer: Number(row.maxTimer),
            examined: Number(row.examined),
            sent: Number(row.sent),
        }]))
        snapshots.set(connectionId, current)

        if (previous === undefined) {
            return []
        }

        const now = new Date()
        const deltas: StatsDelta[] = []
        const fresh = [...current.values()].filter((row) => ! previous.has(`${row.database}\u0000${row.digest}`))
        const texts = fresh.length === 0
            ? new Map<string, string>()
            : new Map((await select<{
                digest: string
                text: string
            }>(client, `SELECT DIGEST AS digest, SQL_TEXT AS text FROM performance_schema.events_statements_history
                WHERE DIGEST IN (?) AND SQL_TEXT IS NOT NULL`, [fresh.map((row) => row.digest)]).catch(() => []))
                .map((row) => [row.digest, row.text]))

        for (const [key, row] of current) {
            const before = previous.get(key)
            const restarted = before === undefined || before.calls > row.calls
            const calls = restarted ? row.calls : row.calls - before.calls

            if (calls <= 0) {
                continue
            }

            const pattern = normalizeQuery(row.text)
            deltas.push({
                database: row.database,
                hash: hashOf(pattern),
                pattern,
                sample: texts.get(row.digest) ?? fillPlaceholders(row.text),
                bucket: splitBucket(now, stats.markers(connectionId, row.database)),
                calls,
                totalMs: (restarted ? row.timer : row.timer - before.timer) / 1e9,
                maxMs: row.maxTimer / 1e9,
                rowsExamined: restarted ? row.examined : row.examined - before.examined,
                rowsSent: restarted ? row.sent : row.sent - before.sent,
                seenAt: now.toISOString(),
            })
        }

        return deltas
    }

    const explainNew = async (connectionId: string, client: Client, database: string): Promise<void> => {
        const hourAgo = new Date(Date.now() - 3600000).toISOString()
        const changed = stats.markers(connectionId, database)[0]?.at ?? ''
        const staleBefore = changed > hourAgo ? changed : hourAgo

        for (const pattern of stats.unexplained(connectionId, database, explainPerHarvest, staleBefore)) {
            const sql = pattern.sample

            if (! explainable(sql)) {
                stats.setKeys(connectionId, database, pattern.hash, [])
                continue
            }

            const keys = await withConnection(client, async (connection) => {
                await useDatabase(connection, database)

                return withTimeout(connection, 5, () => withReadOnlyTransaction(connection, async () => {
                    const [rows] = await connection.query(`EXPLAIN ${sql}`)

                    return (rows as Array<{
                        key: string | null
                    }>).map((row) => row.key).filter((key): key is string => key !== null)
                        .flatMap((key) => key.split(','))
                }))
            }).catch(() => [])
            stats.setKeys(connectionId, database, pattern.hash, [...new Set(keys)])
        }
    }

    const harvestNow = async (connectionId: string, client: Client): Promise<void> => {
        const collected = stats.collected(connectionId)
        const state = stats.serverState(connectionId)

        if (collected.length === 0 || state === null) {
            return
        }

        const databases = collected.map((item) => item.database)

        try {
            let deltas: StatsDelta[]

            if (state.source === 'slow-log') {
                const settings = await readSlowSettings(client)
                const recording = await deps.recording(connectionId)

                if (! recording && (! settings.slowLog || ! settings.logOutput.split(',').includes('TABLE')
                    || Math.abs(settings.longQueryTime * 1000 - thresholdOf(connectionId)) > 0.001)) {
                    await applySlowLog(client, thresholdOf(connectionId))
                }

                const result = await readSlowLog(connectionId, client, databases, Number(state.cursor ?? 0))
                deltas = result.deltas
                state.cursor = String(result.cursor)

                state.overflowAt = result.complete ? state.overflowAt ?? null : new Date().toISOString()

                if (! (state.previous as SlowSettings | null)?.slowLog && ! recording) {
                    await client.pool.query('TRUNCATE TABLE mysql.slow_log')
                }
            } else {
                deltas = await readDigests(connectionId, client, databases)
            }

            stats.addDeltas(connectionId, deltas)

            for (const database of databases) {
                await explainNew(connectionId, client, database)
            }

            stats.prune(new Date(Date.now() - keptDays * 86400000).toISOString())
            state.lastHarvestAt = new Date().toISOString()
            state.error = null
        } catch (failure) {
            state.error = (failure as Error).message
        }

        stats.saveServerState(connectionId, state)
    }

    const harvest = (connectionId: string, client: Client): Promise<void> => {
        const current = running.get(connectionId)

        if (current !== undefined) {
            return current
        }

        const work = harvestNow(connectionId, client).finally(() => {
            running.delete(connectionId)
        })
        running.set(connectionId, work)

        return work
    }

    const enable = async (
        connectionId: string,
        client: Client,
        database: string,
        thresholdMs: number,
    ): Promise<void> => {
        const threshold = Math.min(Math.max(Number.isFinite(thresholdMs) ? thresholdMs : 10, 0), 10000)
        let state = stats.serverState(connectionId)

        if (state === null) {
            const source = await detectSource(client)

            if (source === 'slow-log' && ! isConnectionWritable(client.config)) {
                throw new InvalidRequestError('Collecting turns on the slow query log of the server; the connection '
                    + 'is read-only')
            }

            const [now] = await select<{
                at: string
            }>(client, 'SELECT UNIX_TIMESTAMP(NOW(6)) AS at')
            state = {
                source,
                previous: source === 'slow-log' ? await readSlowSettings(client) : null,
                cursor: source === 'slow-log' ? String(now.at) : null,
                lastHarvestAt: null,
                error: null,
            }
        }

        stats.enable(connectionId, database, threshold)
        stats.saveServerState(connectionId, state)

        if (state.source === 'slow-log') {
            await applySlowLog(client, thresholdOf(connectionId))
        } else {
            await harvest(connectionId, client)
        }
    }

    const disable = async (connectionId: string, client: Client, database: string): Promise<void> => {
        await harvest(connectionId, client)
        stats.disable(connectionId, database)
        const state = stats.serverState(connectionId)

        if (state === null) {
            return
        }

        if (stats.collected(connectionId).length > 0) {
            if (state.source === 'slow-log') {
                await applySlowLog(client, thresholdOf(connectionId))
            }

            return
        }

        if (state.source === 'slow-log' && state.previous !== null) {
            await restoreSlowLog(client, state.previous as SlowSettings)
        }

        snapshots.delete(connectionId)
        stats.saveServerState(connectionId, null)
    }

    const status = async (connectionId: string, client: Client, database: string): Promise<CollectStatus> => {
        const item = stats.collected(connectionId).find((entry) => entry.database === database) ?? null
        const state = stats.serverState(connectionId)
        const source = state?.source ?? await detectSource(client).catch(() => null)
        const range = stats.range(connectionId, database)

        return {
            enabled: item !== null,
            thresholdMs: item?.thresholdMs ?? null,
            enabledAt: item?.enabledAt ?? null,
            source,
            lastHarvestAt: state?.lastHarvestAt ?? null,
            error: state?.error ?? null,
            overflow: state?.overflowAt !== undefined && state.overflowAt !== null
                && Date.now() - new Date(state.overflowAt).getTime() < overflowShownMs,
            canEnable: source === 'performance_schema' || isConnectionWritable(client.config),
            notice: source === 'performance_schema' ? digestNotice : slowLogNotice,
            collectedFrom: range.first,
            collectedTo: range.last,
        }
    }

    const due = (connectionId: string): boolean => {
        const last = stats.serverState(connectionId)?.lastHarvestAt ?? null

        return thresholdOf(connectionId) === 0 || last === null
            || Date.now() - new Date(last).getTime() >= harvestEveryMs - tickMs / 2
    }

    const tick = async (): Promise<void> => {
        const clients = deps.clients()

        for (const connectionId of new Set(stats.collected().map((item) => item.connectionId))) {
            const client = clients.get(connectionId)

            if (client !== undefined && due(connectionId)) {
                await harvest(connectionId, client)
            }
        }
    }

    return {
        enable,
        disable,
        status,
        harvest,
        tick,
        start: (): void => {
            timer ??= setInterval(() => void tick(), tickMs)
            timer.unref()
        },
        stop: async (): Promise<void> => {
            if (timer !== null) {
                clearInterval(timer)
                timer = null
            }

            await Promise.all([...running.values()])
        },
    }
}

export type QueryCollector = ReturnType<typeof createQueryCollector>
