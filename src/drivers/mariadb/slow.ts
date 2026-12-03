import { isConnectionWritable } from '../../access.js'
import { createSlowGroups } from '../../slowlog.js'
import type { SlowGroup, SlowLogStatus, SlowLogWatcher, SlowRecording } from '../types.js'
import { InvalidRequestError } from './browse.js'
import { select, type Client } from './client.js'
import { normalizeQuery } from './live.js'

type Session = {
    startedAt: Date
    stopsAt: Date
    thresholdMs: number
    timer: ReturnType<typeof setTimeout>
    previous: Settings
}

type Settings = {
    slowLog: boolean
    generalLog: boolean
    longQueryTime: number
    logOutput: string
}

type Grouped = {
    total: number
    groups: SlowGroup[]
}

const keptRows = 50000

const description = 'Reads the server\'s slow query log (mysql.slow_log), groups the queries by shape and sorts them '
    + 'by the total time they took. Recording turns the log on for a while with your own threshold and switches it '
    + 'back afterwards; only connections opened after the start are measured.'

const offNotice = 'The slow query log is off or writes only to a file. Record for a few minutes, or open the log '
    + 'file on the Log file tab.'

const flag = (value: unknown): boolean => String(value) === '1' || String(value).toUpperCase() === 'ON'

const readSettings = async (client: Client): Promise<Settings> => {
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

const readGroups = async (client: Client, since: Date): Promise<Grouped> => {
    const rows = await select<{
        time: string
        database: string | null
        ms: number
        sent: number
        examined: number
        sql: string | Buffer
        thread: number
    }>(client, `
        SELECT DATE_FORMAT(start_time, '%Y-%m-%d %H:%i:%s') AS time, NULLIF(db, '') AS \`database\`,
            TIME_TO_SEC(query_time) * 1000 AS ms, rows_sent AS sent, rows_examined AS examined,
            sql_text AS \`sql\`, thread_id AS thread
        FROM mysql.slow_log
        WHERE start_time >= ?
        ORDER BY start_time DESC
        LIMIT ${keptRows}
    `, [since])
    const groups = createSlowGroups(normalizeQuery)

    for (const row of rows) {
        const sql = Buffer.isBuffer(row.sql) ? row.sql.toString('utf8') : String(row.sql)

        if (client.threadIds.has(Number(row.thread)) || /^\s*(use|set timestamp)\b/i.test(sql)) {
            continue
        }

        groups.add({
            time: row.time,
            database: row.database,
            calls: 1,
            totalMs: Number(row.ms),
            maxMs: Number(row.ms),
            rowsExamined: Number(row.examined),
            rowsSent: Number(row.sent),
            sql,
        })
    }

    return {
        total: groups.total(),
        groups: groups.result(),
    }
}

export const createMariadbSlowLog = (client: Client): SlowLogWatcher => {
    let session: Session | null = null
    let last: SlowRecording | null = null

    const stop = async (): Promise<void> => {
        const current = session

        if (current === null) {
            return
        }

        session = null
        clearTimeout(current.timer)
        const recorded = await readGroups(client, current.startedAt).catch(() => null)
        last = recorded === null
            ? null
            : {
                ...recorded,
                thresholdMs: current.thresholdMs,
                finishedAt: new Date().toISOString(),
            }
        await client.pool.query(`SET GLOBAL slow_query_log = ${current.previous.slowLog ? 'ON' : 'OFF'}`)
        await client.pool.query('SET GLOBAL long_query_time = ?', [current.previous.longQueryTime])
        const now = await readSettings(client)
        const outputs = new Set(now.logOutput.split(','))

        if (! current.previous.logOutput.split(',').includes('TABLE') && ! now.slowLog && ! now.generalLog) {
            outputs.delete('TABLE')
        }

        await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',') || 'NONE'])

        if (! current.previous.slowLog) {
            await client.pool.query('TRUNCATE TABLE mysql.slow_log')
        }
    }

    const status = async (): Promise<SlowLogStatus> => {
        const base = {
            recording: session !== null,
            canRecord: isConnectionWritable(client.config),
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

        const settings = await readSettings(client)

        if (! settings.slowLog || ! settings.logOutput.split(',').includes('TABLE')) {
            return {
                ...base,
                available: false,
                finishedAt: null,
                thresholdMs: null,
                total: 0,
                groups: [],
                notice: offNotice,
            }
        }

        return {
            ...base,
            ...await readGroups(client, session?.startedAt ?? new Date(0)),
            available: true,
            finishedAt: null,
            thresholdMs: session?.thresholdMs ?? settings.longQueryTime * 1000,
            notice: null,
        }
    }

    return {
        startNotice: 'The slow query log of the whole server is turned on with your threshold and switched back '
            + 'when recording ends. Slow queries of other projects on this server are recorded too while it runs.',
        start: async (minutes, thresholdMs) => {
            if (! isConnectionWritable(client.config)) {
                throw new InvalidRequestError('Recording changes server settings; the connection is read-only')
            }

            const duration = Math.min(Math.max(minutes, 1), 60) * 60000
            const threshold = Math.min(Math.max(thresholdMs, 0), 60000)
            last = null

            if (session !== null) {
                await client.pool.query('SET GLOBAL long_query_time = ?', [threshold / 1000])
                clearTimeout(session.timer)
                session.stopsAt = new Date(Date.now() + duration)
                session.timer = setTimeout(() => void stop().catch(() => undefined), duration)
                session.thresholdMs = threshold

                return
            }

            const previous = await readSettings(client)
            const outputs = new Set(previous.logOutput.split(',').filter((item) => item !== 'NONE'))
            outputs.add('TABLE')
            await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',')])
            await client.pool.query('SET GLOBAL long_query_time = ?', [threshold / 1000])
            await client.pool.query('SET GLOBAL slow_query_log = ON')
            session = {
                startedAt: new Date(Date.now() - 1000),
                stopsAt: new Date(Date.now() + duration),
                thresholdMs: threshold,
                timer: setTimeout(() => void stop().catch(() => undefined), duration),
                previous,
            }
        },
        stop,
        status,
    }
}
