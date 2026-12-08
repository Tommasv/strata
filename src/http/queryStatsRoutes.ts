import type { FastifyInstance } from 'fastify'
import { ConfirmationRequired } from '../access.js'
import type { Engine } from '../drivers/engine.js'
import { InvalidRequestError } from '../drivers/errors.js'
import type { Client } from '../drivers/mariadb/client.js'
import type { MariadbEngine } from '../drivers/mariadb/engine.js'
import { readIndexUsage } from '../drivers/mariadb/indexUsage.js'
import { listIndexes } from '../drivers/mariadb/introspect.js'
import type { SlowGroup } from '../drivers/types.js'
import { bucketOf, type QueryCollector } from '../queryStats/collector.js'
import { findRedundant, findUnused, readForeignKeyIndexes, readIndexBytes } from '../queryStats/indexHealth.js'
import type { QueryStatsStore, StatsGroup } from '../queryStats/store.js'

type DatabaseParams = {
    connection: string
    database: string
}

type Window = {
    from: string
    to: string
}

export type CollectedGroup = SlowGroup & {
    hash: string
    firstSeen: string
    keys: string[] | null
}

export type ComparedGroup = {
    hash: string
    pattern: string
    sample: string
    before: CollectedGroup | null
    after: CollectedGroup | null
    change: number | null
}

const maxWindowDays = 31

const bucketMilliseconds = 5 * 60000

const maxSpan = 14 * 86400000

const round = (value: number): number => Math.round(value * 10) / 10

const toGroup = (database: string, group: StatsGroup): CollectedGroup => ({
    hash: group.hash,
    pattern: group.pattern,
    sample: group.sample,
    database,
    count: group.calls,
    totalMs: round(group.totalMs),
    averageMs: round(group.totalMs / Math.max(group.calls, 1)),
    maxMs: round(group.maxMs),
    rowsExamined: group.rowsExamined === null ? null : Math.round(group.rowsExamined / Math.max(group.calls, 1)),
    rowsSent: group.rowsSent === null ? null : Math.round(group.rowsSent / Math.max(group.calls, 1)),
    firstSeen: group.firstSeen,
    lastSeen: group.lastSeen,
    keys: group.keys,
})

const timeOf = (value: unknown, name: string): string => {
    const time = new Date(String(value))

    if (typeof value !== 'string' || Number.isNaN(time.getTime())) {
        throw new InvalidRequestError(`Give ${name} as a date and time`)
    }

    return time.toISOString()
}

export const windowOf = (from: unknown, to: unknown, now = new Date()): Window => {
    const window = {
        from: from === undefined || from === ''
            ? new Date(now.getTime() - 86400000).toISOString()
            : timeOf(from, 'from'),
        to: to === undefined || to === '' ? new Date(now.getTime() + 60000).toISOString() : timeOf(to, 'to'),
    }

    if (window.from >= window.to) {
        throw new InvalidRequestError('The time window ends before it starts')
    }

    if (new Date(window.to).getTime() - new Date(window.from).getTime() > maxWindowDays * 86400000) {
        throw new InvalidRequestError(`Choose a time window of at most ${maxWindowDays} days`)
    }

    return window
}

export const compareGroups = (before: CollectedGroup[], after: CollectedGroup[]): ComparedGroup[] => {
    const earlier = new Map(before.map((group) => [group.hash, group]))
    const later = new Map(after.map((group) => [group.hash, group]))

    return [...new Set([...earlier.keys(), ...later.keys()])].map((hash) => {
        const previous = earlier.get(hash) ?? null
        const next = later.get(hash) ?? null
        const any = (next ?? previous) as CollectedGroup

        return {
            hash,
            pattern: any.pattern,
            sample: any.sample,
            before: previous,
            after: next,
            change: previous === null || next === null || previous.averageMs === 0
                ? null
                : round((next.averageMs - previous.averageMs) / previous.averageMs * 100),
        }
    }).sort((left, right) => Math.max(right.before?.totalMs ?? 0, right.after?.totalMs ?? 0)
        - Math.max(left.before?.totalMs ?? 0, left.after?.totalMs ?? 0))
}

export const compareWindows = (at: string, now = new Date()): {
    before: Window
    after: Window
} => {
    const moment = new Date(at).getTime()
    const afterTo = Math.min(Math.max(now.getTime(), moment) + 1, moment + maxSpan)
    const span = Math.max(afterTo - moment, bucketMilliseconds)
    const iso = (time: number): string => new Date(time).toISOString()

    return {
        before: {
            from: bucketOf(new Date(moment - span)),
            to: iso(moment),
        },
        after: {
            from: iso(moment),
            to: iso(afterTo),
        },
    }
}

export const registerQueryStatsRoutes = (app: FastifyInstance, deps: {
    databaseFor: (params: DatabaseParams) => Promise<Engine>
    stats: QueryStatsStore
    collector: QueryCollector
}): void => {
    const { stats, collector } = deps
    const base = '/api/c/:connection/db/:database/query-stats'

    const clientOf = async (params: DatabaseParams): Promise<Client> => {
        const engine = await deps.databaseFor(params)

        if (engine.kind !== 'mariadb') {
            throw new InvalidRequestError('Collecting queries works on MariaDB connections')
        }

        return (engine as MariadbEngine).client
    }

    app.get<{
        Params: DatabaseParams
        Querystring: {
            from?: string
            to?: string
        }
    }>(base, async (request) => {
        const client = await clientOf(request.params)
        const { connection, database } = request.params
        const window = windowOf(request.query.from, request.query.to)

        return {
            status: await collector.status(connection, client, database),
            window,
            groups: stats.groups(connection, database, window.from, window.to).map((group) => toGroup(database, group)),
            markers: stats.markers(connection, database),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            thresholdMs?: number
            confirmed?: boolean
        }
    }>(`${base}/enable`, async (request) => {
        const client = await clientOf(request.params)
        const { connection, database } = request.params
        const status = await collector.status(connection, client, database)

        if (status.source !== 'performance_schema' && ! status.enabled && request.body?.confirmed !== true) {
            throw new ConfirmationRequired(status.notice, 'click', null)
        }

        await collector.enable(connection, client, database, Number(request.body?.thresholdMs ?? 10))

        return collector.status(connection, client, database)
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            forget?: boolean
        }
    }>(`${base}/disable`, async (request) => {
        const client = await clientOf(request.params)
        const { connection, database } = request.params
        await collector.disable(connection, client, database)

        if (request.body?.forget === true) {
            stats.forget(connection, database)
        }

        return collector.status(connection, client, database)
    })

    app.post<{
        Params: DatabaseParams
    }>(`${base}/harvest`, async (request) => {
        const client = await clientOf(request.params)
        const { connection, database } = request.params
        await collector.harvest(connection, client)

        return collector.status(connection, client, database)
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            label?: string
        }
    }>(`${base}/markers`, async (request) => {
        const client = await clientOf(request.params)
        const label = String(request.body?.label ?? '').trim().slice(0, 200)

        if (label === '') {
            throw new InvalidRequestError('Name the change')
        }

        await collector.harvest(request.params.connection, client)

        return stats.addMarker(request.params.connection, request.params.database, label)
    })

    app.get<{
        Params: DatabaseParams
        Querystring: {
            at?: string
        }
    }>(`${base}/compare`, async (request) => {
        await clientOf(request.params)
        const { connection, database } = request.params
        const windows = compareWindows(timeOf(request.query.at, 'the moment of the change'))
        const groupsOf = (window: Window): CollectedGroup[] => stats.groups(connection, database, window.from,
            window.to).map((group) => toGroup(database, group))

        return {
            ...windows,
            groups: compareGroups(groupsOf(windows.before), groupsOf(windows.after)),
        }
    })

    app.get<{
        Params: DatabaseParams
    }>(`${base}/index-health`, async (request) => {
        const client = await clientOf(request.params)
        const { connection, database } = request.params
        const tables = await listIndexes(client, database)
        const bytes = await readIndexBytes(client, database)
        const usage = await readIndexUsage(client, database).catch(() => null)
        const status = await collector.status(connection, client, database)
        const since = status.collectedFrom
        const keys = since === null ? [] : stats.patternKeys(connection, database, since)
        const basis = [
            ...since === null ? [] : ['the collected queries'],
            ...usage?.sources ?? [],
        ]
        const redundant = findRedundant(tables, bytes)
        const repeated = new Set(redundant.map((item) => `${item.table}\u0000${item.index}`))

        return {
            redundant,
            unused: basis.length === 0
                ? []
                : findUnused({
                    tables,
                    bytes,
                    usedKeys: new Set(keys.flatMap((item) => item.keys.map((key) => key.toLowerCase()))),
                    usage,
                    foreignKeys: await readForeignKeyIndexes(client, database, tables),
                }).filter((item) => ! repeated.has(`${item.table}\u0000${item.index}`)),
            basis,
            since,
        }
    })
}
