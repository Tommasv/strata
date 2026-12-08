import type { FastifyInstance } from 'fastify'
import type { Engine } from '../drivers/engine.js'
import { InvalidRequestError } from '../drivers/errors.js'
import { select } from '../drivers/mariadb/client.js'
import type { MariadbEngine } from '../drivers/mariadb/engine.js'
import { readIndexUsage, usageKey } from '../drivers/mariadb/indexUsage.js'
import { analyzeMigration, type IndexUse } from '../migrationCheck/analyze.js'
import { tableFromStructure } from '../migrationCheck/model.js'
import { parseTarget, targetFromServer } from '../migrationCheck/target.js'
import { statementsOf } from '../migrationCheck/tokens.js'

type DatabaseParams = {
    connection: string
    database: string
}

export type MigrationSource = {
    file: string | null
    sql: string
}

const maxSources = 500

const maxBytes = 20 * 1024 * 1024

export const migrationSources = (value: unknown): MigrationSource[] => {
    if (! Array.isArray(value) || value.length === 0) {
        throw new InvalidRequestError('Give the migration to check')
    }

    if (value.length > maxSources) {
        throw new InvalidRequestError(`Give at most ${maxSources} files`)
    }

    const sources = value.map((item: unknown) => {
        const source = item as Partial<MigrationSource> | null

        if (typeof source?.sql !== 'string') {
            throw new InvalidRequestError('Every migration needs its SQL')
        }

        return {
            file: typeof source.file === 'string' && source.file !== '' ? source.file.slice(0, 300) : null,
            sql: source.sql,
        }
    })

    if (sources.reduce((total, source) => total + source.sql.length, 0) > maxBytes) {
        throw new InvalidRequestError('The migration is larger than 20 MB')
    }

    if (sources.every((source) => source.sql.trim() === '')) {
        throw new InvalidRequestError('The migration is empty')
    }

    return sources
}

export const registerMigrationRoutes = (app: FastifyInstance, deps: {
    databaseFor: (params: DatabaseParams) => Promise<Engine>
    collectedKeys?: (connection: string, database: string) => Array<{
        pattern: string
        keys: string[]
    }>
}): void => {
    app.post<{
        Params: DatabaseParams
        Body: {
            sources?: unknown
            server?: string
        }
    }>('/api/c/:connection/db/:database/migration-check', async (request) => {
        const engine = await deps.databaseFor(request.params)

        if (engine.kind !== 'mariadb') {
            throw new InvalidRequestError('The migration check reads MariaDB and MySQL migrations; this connection is '
                + `${engine.kind === 'postgres' ? 'PostgreSQL' : 'SQLite'}`)
        }

        const { client } = engine as MariadbEngine
        const { database } = request.params
        const sources = migrationSources(request.body?.sources)
        const given = typeof request.body?.server === 'string' && request.body.server.trim() !== ''
        const [server] = await select<{
            version: string
        }>(client, 'SELECT VERSION() AS version')
        const target = given ? parseTarget(String(request.body.server)) : targetFromServer(server.version)
        const tables = new Set((await engine.listTables(database)).filter((table) => table.type === 'table')
            .map((table) => table.name))
        const usage = await readIndexUsage(client, database).catch(() => null)
        const collected = deps.collectedKeys?.(request.params.connection, database) ?? []
        const collectedUse = (index: string): string[] => collected
            .filter((item) => item.keys.some((key) => key.toLowerCase() === index.toLowerCase()))
            .map((item) => item.pattern)
        const known = (table: string, index: string): IndexUse | null => usage === null
            ? null
            : usage.indexes.get(usageKey(table, index)) ?? (usage.sources.length === 0
                ? null
                : {
                    reads: 0,
                    queries: [],
                    source: usage.sources.join(' and '),
                })

        return {
            ...await analyzeMigration(sources.flatMap((source) => statementsOf(source.sql, source.file)), {
                target,
                source: given ? 'given' : 'server',
                database,
                lookup: async (name) => tables.has(name)
                    ? tableFromStructure(await engine.describeTable(database, name))
                    : null,
                indexUse: async (table, index): Promise<IndexUse | null> => {
                    const use = known(table, index)
                    const queries = collectedUse(index)

                    if (collected.length === 0) {
                        return use
                    }

                    return {
                        reads: use?.reads ?? null,
                        queries,
                        source: [use?.source, 'collected queries'].filter((part) => part !== undefined).join(' and '),
                    }
                },
            }),
            server: server.version,
        }
    })
}
