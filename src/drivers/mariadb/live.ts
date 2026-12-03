import { isConnectionWritable } from '../../access.js'
import type { LiveQuery, LiveStatus, LiveWatcher, QueryGroup } from '../types.js'
import { select, type Client } from './client.js'
import { InvalidRequestError } from './browse.js'

export type { LiveQuery, LiveStatus, QueryGroup }

type Session = {
    startedAt: Date
    stopsAt: Date
    timer: ReturnType<typeof setTimeout>
    previous: {
        generalLog: string
        logOutput: string
    }
}

export const normalizeQuery = (sql: string): string => sql
    .replace(/'(?:[^'\\]|\\.)*'/g, '?')
    .replace(/"(?:[^"\\]|\\.)*"/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '?')
    .replace(/\b\d+(\.\d+)?\b/g, '?')
    .replace(/\(\s*\?(\s*,\s*\?)*\s*\)/g, '(?)')
    .replace(/\s+/g, ' ')
    .trim()

const connectDatabase = (argument: string): string | null => {
    const match = /\bon\s+(\S+)/i.exec(argument)

    return match === null || match[1] === 'using' ? null : match[1]
}

const description = 'Turns on the server\'s general query log for 10 minutes, groups identical queries and flags '
    + 'the ones repeated many times in a second (typical N+1 problem). The log is switched off and cleared again '
    + 'afterwards.'

export const createLiveLog = () => {
    const sessions = new Map<string, Session>()

    const restore = async (client: Client): Promise<void> => {
        const session = sessions.get(client.config.id)

        if (session === undefined) {
            return
        }

        clearTimeout(session.timer)
        sessions.delete(client.config.id)
        await client.pool.query(`SET GLOBAL general_log = ${session.previous.generalLog === 'ON' ? 'ON' : 'OFF'}`)
        const [current] = await select<{
            slowLog: unknown
            logOutput: string
        }>(client, 'SELECT @@global.slow_query_log AS slowLog, @@global.log_output AS logOutput')
        const keepTable = ['1', 'ON'].includes(String(current.slowLog)) && current.logOutput.includes('TABLE')
        const outputs = new Set(session.previous.logOutput.split(',').filter((item) => ! keepTable || item !== 'NONE'))

        if (keepTable) {
            outputs.add('TABLE')
        }

        await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',')])

        if (session.previous.generalLog !== 'ON') {
            await client.pool.query('TRUNCATE TABLE mysql.general_log')
        }
    }

    return {
        start: async (client: Client, minutes: number): Promise<void> => {
            if (! isConnectionWritable(client.config)) {
                throw new InvalidRequestError('Watching queries changes server settings; the connection is read-only')
            }

            const duration = Math.min(Math.max(minutes, 1), 30)
            const existing = sessions.get(client.config.id)

            if (existing !== undefined) {
                clearTimeout(existing.timer)
                existing.stopsAt = new Date(Date.now() + duration * 60000)
                existing.timer = setTimeout(() => void restore(client), duration * 60000)

                return
            }

            const [state] = await select<{
                generalLog: string
                logOutput: string
            }>(client, 'SELECT @@global.general_log AS generalLog, @@global.log_output AS logOutput')
            const previous = {
                generalLog: String(state.generalLog) === '1' || String(state.generalLog) === 'ON' ? 'ON' : 'OFF',
                logOutput: state.logOutput,
            }
            const outputs = new Set(previous.logOutput.split(',').filter((item) => item !== 'NONE'))
            outputs.add('TABLE')
            await client.pool.query('SET GLOBAL log_output = ?', [[...outputs].join(',')])
            await client.pool.query('SET GLOBAL general_log = ON')
            sessions.set(client.config.id, {
                startedAt: new Date(),
                stopsAt: new Date(Date.now() + duration * 60000),
                timer: setTimeout(() => void restore(client), duration * 60000),
                previous,
            })
        },
        stop: restore,
        stopAll: async (clients: Iterable<Client>): Promise<void> => {
            for (const client of clients) {
                await restore(client).catch(() => undefined)
            }
        },
        status: async (client: Client, database: string | null, limit: number): Promise<LiveStatus> => {
            const session = sessions.get(client.config.id)

            if (session === undefined) {
                return {
                    active: false,
                    startedAt: null,
                    stopsAt: null,
                    queries: [],
                    groups: [],
                    truncated: false,
                    exact: false,
                    description,
                }
            }

            const rows = await select<{
                time: string
                thread: string
                command: string
                argument: string | Buffer
            }>(client, `
                SELECT event_time AS time, thread_id AS thread, command_type AS command, argument
                FROM mysql.general_log
                WHERE event_time >= ? AND command_type IN ('Connect', 'Init DB', 'Query', 'Execute')
                ORDER BY event_time
            `, [session.startedAt])
            const threadDatabase = new Map<number, string | null>()
            const queries: LiveQuery[] = []

            for (const row of rows) {
                const thread = Number(row.thread)
                const argument = Buffer.isBuffer(row.argument) ? row.argument.toString('utf8') : String(row.argument)

                if (client.threadIds.has(thread)) {
                    continue
                }

                if (row.command === 'Connect') {
                    threadDatabase.set(thread, connectDatabase(argument))
                    continue
                }

                if (row.command === 'Init DB') {
                    threadDatabase.set(thread, argument)
                    continue
                }

                const use = /^\s*use\s+`?([^`\s;]+)`?/i.exec(argument)

                if (use !== null) {
                    threadDatabase.set(thread, use[1])
                    continue
                }

                const current = threadDatabase.get(thread) ?? null

                if (database !== null && current !== database) {
                    continue
                }

                queries.push({
                    time: String(row.time),
                    thread,
                    database: current,
                    sql: argument,
                })
            }

            const groups = new Map<string, QueryGroup & {
                times: number[]
            }>()

            for (const query of queries) {
                const pattern = normalizeQuery(query.sql)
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

            const result = [...groups.values()].map(({
                times,
                ...group
            }) => ({
                ...group,
                repeatedInBurst: times.some((time, index) => index >= 9 && time - times[index - 9] <= 1000),
            })).sort((a, b) => b.count - a.count)

            return {
                active: true,
                startedAt: session.startedAt.toISOString(),
                stopsAt: session.stopsAt.toISOString(),
                queries: queries.slice(-limit).reverse(),
                groups: result.slice(0, 100),
                truncated: queries.length > limit,
                exact: false,
                description,
            }
        },
    }
}

export type LiveLog = ReturnType<typeof createLiveLog>

export const createMariadbLive = (client: Client): LiveWatcher => {
    const log = createLiveLog()

    return {
        startNotice: 'The general query log of the whole server is turned on for 10 minutes and turned off and '
            + 'cleared again afterwards. Other projects on this server are logged too while it runs.',
        start: (minutes) => log.start(client, minutes),
        stop: () => log.stop(client),
        status: (database, limit) => log.status(client, database, limit),
    }
}
