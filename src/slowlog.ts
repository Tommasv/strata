import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { createGunzip, createZstdDecompress } from 'node:zlib'
import { normalizeQuery } from './drivers/mariadb/live.js'
import { peekCompression } from './drivers/mariadb/transfer.js'
import { normalizePostgresQuery } from './drivers/postgres/live.js'
import type { SlowGroup, SlowLogFile, SlowQuery } from './drivers/types.js'

type Totals = {
    pattern: string
    database: string | null
    count: number
    totalMs: number
    maxMs: number
    sample: string
    sampleMs: number
    examined: number | null
    sent: number | null
    lastSeen: string | null
}

type Entry = {
    time: string | null
    database: string | null
    durationMs: number | null
    rowsExamined: number | null
    rowsSent: number | null
    lines: string[]
}

const maxSample = 20000

const keptGroups = 500

export const createSlowGroups = (normalize: (sql: string) => string) => {
    const groups = new Map<string, Totals>()
    let total = 0

    return {
        add: (query: SlowQuery): void => {
            const pattern = normalize(query.sql)
            const key = `${query.database ?? ''}\u0000${pattern}`
            const group = groups.get(key) ?? {
                pattern,
                database: query.database,
                count: 0,
                totalMs: 0,
                maxMs: 0,
                sample: '',
                sampleMs: -1,
                examined: null,
                sent: null,
                lastSeen: null,
            }
            const single = query.totalMs / Math.max(query.calls, 1)
            total += query.calls
            group.count += query.calls
            group.totalMs += query.totalMs
            group.maxMs = Math.max(group.maxMs, query.maxMs)
            group.examined = query.rowsExamined === null ? group.examined : (group.examined ?? 0) + query.rowsExamined
            group.sent = query.rowsSent === null ? group.sent : (group.sent ?? 0) + query.rowsSent

            if (single > group.sampleMs) {
                group.sample = query.sql.slice(0, maxSample)
                group.sampleMs = single
            }

            if (query.time !== null && (group.lastSeen === null || query.time > group.lastSeen)) {
                group.lastSeen = query.time
            }

            groups.set(key, group)
        },
        total: (): number => total,
        result: (): SlowGroup[] => [...groups.values()]
            .sort((a, b) => b.totalMs - a.totalMs)
            .slice(0, keptGroups)
            .map((group) => ({
                pattern: group.pattern,
                sample: group.sample,
                database: group.database,
                count: group.count,
                totalMs: Math.round(group.totalMs * 10) / 10,
                averageMs: Math.round(group.totalMs / group.count * 10) / 10,
                maxMs: Math.round(group.maxMs * 10) / 10,
                rowsExamined: group.examined === null ? null : Math.round(group.examined / group.count),
                rowsSent: group.sent === null ? null : Math.round(group.sent / group.count),
                lastSeen: group.lastSeen,
            })),
    }
}

const emptyEntry = (database: string | null): Entry => ({
    time: null,
    database,
    durationMs: null,
    rowsExamined: null,
    rowsSent: null,
    lines: [],
})

const toQuery = (entry: Entry): SlowQuery | null => {
    const sql = entry.lines.join('\n').trim().replace(/;\s*$/, '')

    if (entry.durationMs === null || sql === '') {
        return null
    }

    return {
        time: entry.time,
        database: entry.database,
        calls: 1,
        totalMs: entry.durationMs,
        maxMs: entry.durationMs,
        rowsExamined: entry.rowsExamined,
        rowsSent: entry.rowsSent,
        sql,
    }
}

const shortTime = /^(\d{2})(\d{2})(\d{2})\s+(\d{1,2}):(\d{2}):(\d{2})/

const parseTime = (value: string): string | null => {
    const short = shortTime.exec(value)

    if (short !== null) {
        const [, year, month, day, hour, minute, second] = short

        return `20${year}-${month}-${day} ${hour.padStart(2, '0')}:${minute}:${second}`
    }

    const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.exec(value)

    return iso === null ? null : iso[0].replace('T', ' ')
}

const numberAfter = (line: string, label: string): number | null => {
    const match = new RegExp(`\\b${label}:\\s*([\\d.]+)`).exec(line)

    return match === null ? null : Number(match[1])
}

const serverHeader = /^(\S+, Version: |Tcp port: |Time\s+Id\s+Command\s+Argument)/

export const createMariadbSlowParser = (emit: (query: SlowQuery) => void) => {
    let database: string | null = null
    let entry = emptyEntry(null)
    let pendingTime: string | null = null

    const flush = (): void => {
        const query = toQuery(entry)

        if (query !== null) {
            emit(query)
        }

        entry = emptyEntry(database)
        entry.time = pendingTime
    }

    return {
        line: (line: string): void => {
            if (line.startsWith('# ')) {
                if (entry.lines.length > 0) {
                    flush()
                }

                if (line.startsWith('# Time:')) {
                    pendingTime = parseTime(line.slice(7).trim())
                    entry.time = pendingTime
                }

                const schema = /\bSchema:\s*(\S+)/.exec(line)

                if (schema !== null) {
                    database = schema[1]
                    entry.database = database
                }

                if (line.startsWith('# Query_time:')) {
                    entry.durationMs = (numberAfter(line, 'Query_time') ?? 0) * 1000
                    entry.rowsSent = numberAfter(line, 'Rows_sent')
                    entry.rowsExamined = numberAfter(line, 'Rows_examined')
                }

                return
            }

            if (serverHeader.test(line)) {
                return
            }

            const use = /^\s*use\s+`?([^`\s;]+)`?\s*;\s*$/i.exec(line)

            if (use !== null && entry.lines.length === 0) {
                database = use[1]
                entry.database = database

                return
            }

            const timestamp = /^\s*SET timestamp=(\d+)(?:\.\d+)?;\s*$/i.exec(line)

            if (timestamp !== null && entry.lines.length === 0) {
                entry.time = new Date(Number(timestamp[1]) * 1000).toISOString().slice(0, 19).replace('T', ' ')

                return
            }

            if (entry.durationMs !== null) {
                entry.lines.push(line)
            }
        },
        end: flush,
    }
}

const postgresDuration = new RegExp('^(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})?.*?\\bLOG:\\s+duration: '
    + '([\\d.]+) ms\\s+(statement|execute [^:]*|bind [^:]*|parse [^:]*): (.*)$')

const postgresDatabase = (line: string): string | null => {
    const explicit = /\bdb=([\w.-]+)/.exec(line)

    if (explicit !== null) {
        return explicit[1]
    }

    const prefix = /\]\s+[\w.-]*@([\w.-]+)\s/.exec(line)

    return prefix === null || prefix[1] === '' ? null : prefix[1]
}

export const createPostgresSlowParser = (emit: (query: SlowQuery) => void) => {
    let entry: Entry | null = null

    const flush = (): void => {
        const query = entry === null ? null : toQuery(entry)

        if (query !== null) {
            emit(query)
        }

        entry = null
    }

    return {
        line: (line: string): void => {
            if (line.startsWith('\t') && entry !== null) {
                entry.lines.push(line.slice(1))

                return
            }

            flush()
            const match = postgresDuration.exec(line)

            if (match === null || /^(bind|parse) /.test(match[3])) {
                return
            }

            entry = {
                time: match[1] ?? null,
                database: postgresDatabase(line),
                durationMs: Number(match[2]),
                rowsExamined: null,
                rowsSent: null,
                lines: [match[4]],
            }
        },
        end: flush,
    }
}

const decompressed = async (input: Readable): Promise<Readable> => {
    const { compression, rest } = await peekCompression(input)

    if (compression === 'none') {
        return rest
    }

    return rest.pipe(compression === 'gzip' ? createGunzip() : createZstdDecompress())
}

export const parseSlowLog = async (input: Readable): Promise<SlowLogFile> => {
    const mariadb = createSlowGroups(normalizeQuery)
    const postgres = createSlowGroups(normalizePostgresQuery)
    const parsers = [
        createMariadbSlowParser(mariadb.add),
        createPostgresSlowParser(postgres.add),
    ]
    const lines = createInterface({
        input: await decompressed(input),
        crlfDelay: Infinity,
    })

    for await (const line of lines) {
        parsers.forEach((parser) => parser.line(line))
    }

    parsers.forEach((parser) => parser.end())

    if (mariadb.total() === 0 && postgres.total() === 0) {
        return {
            format: null,
            total: 0,
            groups: [],
        }
    }

    const winner = mariadb.total() >= postgres.total() ? mariadb : postgres

    return {
        format: winner === mariadb ? 'mariadb' : 'postgres',
        total: winner.total(),
        groups: winner.result(),
    }
}
