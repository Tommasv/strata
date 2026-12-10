import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
    AccessError,
    assertTypedConfirmation,
    assertWritable,
    ConfirmationRequired,
    connectionReadOnlyReason,
    isAllowedHost,
    isConnectionWritable,
    isAllowedOrigin,
    isSnapshotDatabase,
    isSystemDatabase,
} from '../access.js'
import { createAccounts } from '../accounts.js'
import { currentViewer, isAdmin, roleOf } from '../auth.js'
import { checkRewrite, measureQuery, type Measured } from '../advisor/trial.js'
import { askClaude, type ChatTurn } from '../ai/assistant.js'
import { buildContext } from '../ai/context.js'
import type { Config, ConnectionConfig } from '../config.js'
import type { Engine } from '../drivers/engine.js'
import { ConflictError, InvalidRequestError, NotFoundError } from '../drivers/errors.js'
import { createEngine } from '../drivers/index.js'
import { isSqlFunction, SqlCall } from '../drivers/sqlCall.js'
import {
    anonymizeRules,
    detectColumns,
    findSuspects,
    ruleSources,
    sampledColumns,
    type AnonymizeRule,
    type ColumnName,
    type ColumnRule,
    type ColumnSamples,
    type RuleResolver,
    type RuleSource,
    type SourcedRule,
} from '../drivers/anonymize.js'
import { importThenAnonymize } from '../drivers/anonymizedImport.js'
import { replaceRequest } from '../drivers/replace.js'
import { userChange } from '../drivers/users.js'
import { singleTableSelect, type Dialect } from '../parse.js'
import {
    createRulesFileStore,
    parseRulesFile,
    resolveRules,
    rulesFileName,
    type RulesFile,
} from '../anonymizeRules.js'
import type { Client } from '../drivers/mariadb/client.js'
import type { MariadbEngine } from '../drivers/mariadb/engine.js'
import { errorMessage } from '../drivers/postgres/query.js'
import type {
    AlterRequest,
    Column,
    Compression,
    CreateTableRequest,
    MaintenanceAction,
    ObjectChange,
    Filter,
    ImportProgress,
    Mutation,
    RowFormat,
    RowsRequest,
    TableAction,
} from '../drivers/types.js'
import { heavyMaintenance } from '../drivers/maintenance.js'
import { generateRows } from '../generate.js'
import { readMigrations } from '../migrations.js'
import {
    checkOptions,
    collectQueries,
    compareSets,
    givenQueries,
    measureSet,
    type Baseline,
} from '../querycheck.js'
import { isReadStatement, splitStatements } from '../sql.js'
import { markOpened, normalizeLayout } from '../sidebar.js'
import { createQueryCollector } from '../queryStats/collector.js'
import { parseSlowLog } from '../slowlog.js'
import { createSnapshotService, NotFound, type SnapshotService } from '../snapshots.js'
import { viewName, viewState, type TableView, type TableViewState } from '../tableViews.js'
import type { Settings } from '../settings.js'
import type { Store } from '../store.js'
import type { TunnelPool } from '../tunnel.js'
import { chunkBytes, createUploadStore } from '../uploads.js'
import { applyValueFunction, isValueFunction } from '../valueFunctions.js'
import { createSecretBox } from '../secrets.js'
import { createSsoClient, type SsoClient } from '../sso.js'
import { newSetupCode, registerAuth } from './authRoutes.js'
import { registerMigrationRoutes } from './migrationRoutes.js'
import { registerQueryStatsRoutes } from './queryStatsRoutes.js'
import { registerSettingsRoutes } from './settingsRoutes.js'

const isUpload = (value: unknown): value is {
    base64: string
} => typeof value === 'object' && value !== null && typeof (value as {
    base64?: unknown
}).base64 === 'string'

const mutationValues = (values: Record<string, unknown>, functions: Record<string, unknown>):
    Record<string, unknown> => {
    const result = Object.fromEntries(Object.entries(values).map(([name, value]) =>
        [name, isUpload(value) ? Buffer.from(value.base64, 'base64') : value]))

    for (const [name, call] of Object.entries(functions)) {
        if (! isSqlFunction(call)) {
            throw new InvalidRequestError(`Unknown database function ${String(call)}`)
        }

        result[name] = new SqlCall(call)
    }

    return result
}

const plainValues = (value: unknown): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new InvalidRequestError('values must be an object')
    }

    for (const [name, item] of Object.entries(value)) {
        if (item !== null && ! ['string', 'number', 'boolean'].includes(typeof item)) {
            throw new InvalidRequestError(`The value of ${name} must be text, a number or null`)
        }
    }

    return value as Record<string, unknown>
}

const shortenBinary = (sql: string): string => sql.replace(/(X'|'\\x)([0-9a-f]{64})([0-9a-f]+)'(::bytea)?/g,
    (_match, prefix: string, head: string, rest: string, cast: string | undefined) =>
        `${prefix}${head}…'${cast ?? ''} /* ${(head.length + rest.length) / 2} bytes */`)

export type AppOptions = {
    config: Config
    store: Store
    uiDir: string | null
    settings?: {
        service: Settings
        tunnels: TunnelPool<ConnectionConfig>
    }
    ssoClient?: SsoClient
    announce?: boolean
}

type DatabaseParams = {
    connection: string
    database: string
}

type TableParams = DatabaseParams & {
    table: string
}

const contentTypes: Record<RowFormat, string> = {
    csv: 'text/csv; charset=utf-8',
    json: 'application/json; charset=utf-8',
    sql: 'application/sql; charset=utf-8',
}

const rowFormat = (value: unknown): RowFormat => {
    if (value === 'csv' || value === 'json' || value === 'sql') {
        return value
    }

    throw new InvalidRequestError('format must be csv, json or sql')
}

const filtersFrom = (value: unknown): Filter[] => {
    if (value === undefined || value === '') {
        return []
    }

    const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value

    if (! Array.isArray(parsed)) {
        throw new InvalidRequestError('filters must be a list')
    }

    return parsed as Filter[]
}

const attachment = (reply: FastifyReply, filename: string, type: string): FastifyReply => reply
    .header('content-type', type)
    .header('content-disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`)

class ConnectionProblem extends Error {
    readonly statusCode = 503
}

class AiUnavailable extends Error {
    readonly statusCode = 409
}

const validName = (value: unknown, engine: Engine): string => {
    const name = String(value ?? '').trim()

    if (! /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name) || isSystemDatabase(name, engine.kind)
        || isSnapshotDatabase(name)) {
        throw new InvalidRequestError('Use 1–64 letters, digits, underscores or dashes for the database name')
    }

    return name
}

const decodeHeader = (value: string): string => {
    try {
        return decodeURIComponent(value)
    } catch {
        return value
    }
}

const uploadLimit = 64 * 1024 ** 3

export const createApp = (options: AppOptions): {
    app: FastifyInstance
    engines: Map<string, Engine>
    clients: Map<string, Client>
    snapshots: SnapshotService
    setupCode: () => string | null
    close: () => Promise<void>
} => {
    const { config, store } = options
    const app = Fastify({
        logger: false,
        bodyLimit: 10 * 1024 * 1024,
        trustProxy: config.environment === 'production' ? ['loopback', 'linklocal', 'uniquelocal'] : false,
    })
    const accounts = createAccounts({
        store,
        box: createSecretBox(config.dataDir),
        fileUsers: () => config.users,
        fileProviders: () => config.sso,
        fileRequireSecondFactor: () => config.requireSecondFactor,
        connectionIds: () => config.connections.map((connection) => connection.id),
    })
    let setupCode = config.environment === 'production' && ! accounts.signInRequired() ? newSetupCode() : null

    if (setupCode !== null && options.announce !== false) {
        console.log('Strata has no users yet. Open it and create the first administrator with the setup code '
            + setupCode)
    }

    const engines = new Map(config.connections.map((connection) => [
        connection.id,
        createEngine(connection, config.dataDir),
    ]))
    const clients = new Map([...engines.values()]
        .filter((engine): engine is MariadbEngine => engine.kind === 'mariadb')
        .map((engine) => [engine.config.id, engine.client]))
    const snapshots = createSnapshotService(store, () => config.keepAutoSnapshots,
        () => config.instantRestoreMiB)
    const imports = new Map<string, ImportProgress & {
        state?: 'running' | 'done' | 'failed'
        result?: unknown
        error?: string
    }>()
    const uploads = createUploadStore(join(config.dataDir, 'uploads'))
    const rulesFiles = createRulesFileStore()
    const uploader = (): string | null => currentViewer()?.name ?? null
    const uploadedBody = (request: FastifyRequest): Readable => {
        const id = request.headers['x-strata-upload']

        return typeof id === 'string' ? uploads.open(id, uploader()) : request.body as Readable
    }

    app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload))

    app.addHook('onRequest', async (request, reply) => {
        if (! isAllowedHost(config.allowedHosts, request.headers.host)) {
            return reply.code(403).send({
                error: 'Host not allowed; add it to allowedHosts in the connections file',
            })
        }

        if (! isAllowedOrigin(config.allowedHosts, request.headers.origin)) {
            return reply.code(403).send({
                error: 'Cross-origin requests are not allowed',
            })
        }

        if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers['x-strata'] !== '1') {
            return reply.code(403).send({
                error: 'Missing X-Strata header',
            })
        }
    })

    registerAuth(app, {
        config,
        store,
        accounts,
        sso: options.ssoClient ?? createSsoClient(),
        settingsAvailable: options.settings !== undefined,
        setupCode: () => setupCode,
        clearSetupCode: () => {
            setupCode = null
        },
    })

    const assertOperationAccess = (connectionId: string, write: boolean): void => {
        const engine = engines.get(connectionId)
        const role = roleOf(currentViewer(), connectionId)

        if (engine === undefined || role === null) {
            throw new NotFound('Operation does not exist')
        }

        if (write && ! isConnectionWritable(engine.config)) {
            throw new AccessError(`Your account can only read connection ${engine.config.label}`)
        }
    }

    app.setErrorHandler((error: Error & {
        statusCode?: number
        sqlMessage?: string
        severity?: string
        code?: string
    }, _request, reply) => {
        if (error instanceof ConfirmationRequired) {
            return reply.code(409).send({
                error: error.message,
                confirmation: error.confirmation,
                expected: error.expected,
            })
        }

        if (error.sqlMessage !== undefined) {
            return reply.code(400).send({
                error: error.sqlMessage,
            })
        }

        if (typeof error.severity === 'string' && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
            return reply.code(error.code === '42501' ? 403 : 400).send({
                error: errorMessage(error),
            })
        }

        if (error.name === 'SqliteError') {
            return reply.code(400).send({
                error: error.message,
            })
        }

        if (error instanceof SyntaxError) {
            return reply.code(400).send({
                error: error.message,
            })
        }

        return reply.code(error.statusCode ?? 500).send({
            error: error.message,
        })
    })

    const clientFor = (id: string): Engine => {
        const engine = engines.get(id)

        if (engine === undefined) {
            throw new NotFound(`Connection ${id} is not configured`)
        }

        if (engine.config.problem !== null) {
            throw new ConnectionProblem(`${engine.config.label}: ${engine.config.problem}`)
        }

        return engine
    }

    const assertConnectionWritable = (engine: Engine): void => {
        const reason = connectionReadOnlyReason(engine.config)

        if (reason !== null) {
            throw new AccessError(reason)
        }
    }

    const databaseFor = async (params: DatabaseParams): Promise<Engine> => {
        const engine = clientFor(params.connection)

        if (! await engine.databaseExists(params.database)) {
            throw new NotFoundError(`Database ${params.database} does not exist`)
        }

        return engine
    }

    const tableFor = async (params: TableParams) => {
        const engine = await databaseFor(params)

        return {
            client: engine,
            structure: await engine.describeTable(params.database, params.table),
        }
    }

    app.get('/api/health', async () => ({
        ok: true,
    }))

    app.get('/api/connections', async () => config.connections
        .filter((connection) => roleOf(currentViewer(), connection.id) !== null)
        .map((connection) => ({
            id: connection.id,
            label: connection.label,
            engine: connection.engine,
            features: engines.get(connection.id)?.features,
            host: connection.remote?.host ?? connection.host,
            port: connection.remote?.port ?? connection.port,
            via: connection.ssh === null
                ? null
                : `${connection.ssh.user}@${connection.ssh.host}:${connection.ssh.port}`,
            user: connection.user,
            mode: isConnectionWritable(connection) ? connection.mode : 'readOnly',
            environment: connection.environment,
            writable: isConnectionWritable(connection) ? connection.writable : [],
            color: connection.color,
            problem: connection.problem,
            ai: connection.ai && config.ai !== null,
        })))

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/databases', async (request) =>
        clientFor(request.params.connection).listDatabases())

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/collations', async (request) =>
        clientFor(request.params.connection).listCollations())

    app.post<{
        Params: {
            connection: string
        }
        Body: {
            name?: string
            collation?: string
        }
    }>('/api/c/:connection/databases', async (request) => {
        const name = String(request.body?.name ?? '').trim()
        const collation = request.body?.collation
        await clientFor(request.params.connection).createDatabase(name,
            collation === undefined || collation === '' ? null : String(collation))

        return {
            name,
        }
    })

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/tables', async (request) =>
        (await databaseFor(request.params)).listTables(request.params.database))

    app.get<{
        Params: TableParams
    }>('/api/c/:connection/db/:database/tables/:table', async (request) =>
        (await tableFor(request.params)).structure)

    app.post<{
        Params: TableParams
        Body: Partial<RowsRequest>
    }>(
        '/api/c/:connection/db/:database/tables/:table/rows',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            const body = request.body ?? {}

            return client.readRows(request.params.database, structure, {
                filters: filtersFrom(body.filters),
                sort: body.sort ?? null,
                direction: body.direction === 'desc' ? 'desc' : 'asc',
                limit: body.limit ?? 100,
                offset: body.offset ?? 0,
                after: body.after ?? null,
            }, config.queryTimeoutSeconds)
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            filters?: Filter[]
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/count',
        async (request) => {
            const { client, structure } = await tableFor(request.params)

            return {
                count: await client.countRows(request.params.database, structure,
                    filtersFrom(request.body?.filters), config.queryTimeoutSeconds),
            }
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            column?: string
            filters?: Filter[]
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/values',
        async (request) => {
            const { client, structure } = await tableFor(request.params)

            if (typeof request.body?.column !== 'string') {
                throw new InvalidRequestError('column is required')
            }

            return client.valueCounts(request.params.database, structure, request.body.column,
                filtersFrom(request.body.filters), config.queryTimeoutSeconds)
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            column?: string
            filters?: Filter[]
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/range',
        async (request) => {
            const { client, structure } = await tableFor(request.params)

            if (typeof request.body?.column !== 'string') {
                throw new InvalidRequestError('column is required')
            }

            return client.valueRange(request.params.database, structure, request.body.column,
                filtersFrom(request.body.filters), config.queryTimeoutSeconds)
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            row: Record<string, string | number | null>
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/references',
        async (request) => {
            const { client, structure } = await tableFor(request.params)

            return client.referencingRows(request.params.database, structure, request.body.row,
                config.queryTimeoutSeconds)
        },
    )

    app.post<{
        Params: TableParams
        Body: Mutation & {
            preview?: boolean
            functions?: Record<string, unknown>
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/mutate',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)
            const mutation: Mutation = {
                action: request.body.action,
                key: request.body.key ?? {},
                values: mutationValues(request.body.values ?? {}, request.body.functions ?? {}),
                expected: request.body.expected,
            }

            if (! ['insert', 'update', 'delete'].includes(mutation.action)) {
                throw new InvalidRequestError('action must be insert, update or delete')
            }

            if (request.body.preview === true) {
                return {
                    sql: shortenBinary(client.previewMutation(request.params.database, structure, mutation)),
                }
            }

            const result = await client.applyMutation(request.params.database, structure, mutation)

            return {
                ...result,
                sql: shortenBinary(result.sql),
            }
        },
    )

    app.post<{
        Body: {
            function?: unknown
            value?: unknown
        }
    }>('/api/value-function', async (request) => {
        const name = request.body?.function

        if (! isValueFunction(name)) {
            throw new InvalidRequestError('Unknown function')
        }

        if (typeof request.body.value !== 'string') {
            throw new InvalidRequestError('value must be a string')
        }

        return {
            value: await applyValueFunction(name, request.body.value),
        }
    })

    app.post<{
        Params: TableParams
        Body: {
            keys: Array<Record<string, unknown>>
            preview?: boolean
            confirmed?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/delete-rows',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)
            const keys = Array.isArray(request.body?.keys) ? request.body.keys : []
            const statements = client.previewRowChanges(request.params.database, structure, keys, null)

            if (request.body.preview === true) {
                return {
                    statements,
                }
            }

            if (request.body.confirmed !== true) {
                throw new ConfirmationRequired(`Delete ${keys.length} rows from ${request.params.table}?`, 'click',
                    null)
            }

            return {
                deleted: await client.changeRows(request.params.database, structure, keys, null),
            }
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            count?: number
            preview?: boolean
            confirmed?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/generate',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)
            const count = Number(request.body?.count ?? 0)

            if (request.body?.preview === true) {
                const sample = await generateRows(client, request.params.database, structure, Math.min(count, 5) || 1,
                    config.queryTimeoutSeconds)

                return {
                    columns: sample.columns,
                    plan: sample.plan,
                    skipped: sample.skipped,
                    rows: sample.rows,
                    ignoreDuplicates: sample.ignoreDuplicates,
                }
            }

            if (request.body?.confirmed !== true) {
                throw new ConfirmationRequired(`Insert ${count} generated rows into ${request.params.table}?`, 'click',
                    null)
            }

            const generated = await generateRows(client, request.params.database, structure, count,
                config.queryTimeoutSeconds)

            return {
                inserted: await client.insertRows(request.params.database, structure, generated.columns,
                    generated.rows, generated.ignoreDuplicates),
                requested: count,
            }
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            keys: Array<Record<string, unknown>>
            values: Record<string, unknown>
            preview?: boolean
            confirmed?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/update-rows',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)
            const keys = Array.isArray(request.body?.keys) ? request.body.keys : []
            const values = request.body?.values ?? {}
            const statements = client.previewRowChanges(request.params.database, structure, keys, values)

            if (request.body.preview === true) {
                return {
                    statements,
                }
            }

            if (request.body.confirmed !== true) {
                throw new ConfirmationRequired(`Change ${keys.length} rows of ${request.params.table}?`, 'click',
                    null)
            }

            return {
                updated: await client.changeRows(request.params.database, structure, keys, values),
            }
        },
    )

    app.post<{
        Params: TableParams
        Body: {
            action?: unknown
            filters?: unknown
            values?: unknown
            preview?: boolean
            expected?: unknown
            confirmText?: string
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/change-matching',
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)
            const body = request.body ?? {}

            if (body.action !== 'update' && body.action !== 'delete') {
                throw new InvalidRequestError('action must be update or delete')
            }

            const filters = filtersFrom(body.filters)
            const values = body.action === 'delete' ? null : plainValues(body.values)
            const sql = client.previewFilteredChange(request.params.database, structure, filters, values)

            if (body.preview === true) {
                return {
                    sql: shortenBinary(sql),
                    count: await client.countRows(request.params.database, structure, filters,
                        config.queryTimeoutSeconds),
                }
            }

            if (typeof body.expected !== 'number' || ! Number.isSafeInteger(body.expected) || body.expected < 0) {
                throw new InvalidRequestError('expected must be the row count from the preview')
            }

            assertTypedConfirmation(request.params.table, body.confirmText, `This ${body.action === 'delete'
                ? 'deletes' : 'changes'} ${body.expected} rows of ${request.params.table}`)

            return {
                changed: await client.changeFilteredRows(request.params.database, structure, filters, values,
                    body.expected),
            }
        },
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            tables: string[]
            action: TableAction
            ignoreForeignKeys?: boolean
            saveState?: boolean
            preview?: boolean
            confirmText?: string
        }
    }>(
        '/api/c/:connection/db/:database/tables-action',
        async (request) => {
            const client = await databaseFor(request.params)
            assertWritable(client.config, request.params.database)
            const names = Array.isArray(request.body?.tables) ? request.body.tables.map(String) : []
            const plan = await client.planTables(request.params.database, names, request.body.action,
                request.body.ignoreForeignKeys === true)

            if (request.body.preview === true) {
                return plan
            }

            const expected = plan.tables.length === 1 ? plan.tables[0] : request.params.database
            assertTypedConfirmation(expected, request.body.confirmText,
                `This removes ${plan.tables.length === 1 ? plan.tables[0] : `${plan.tables.length} tables`}`)

            if (request.body.saveState === true) {
                await snapshots.saveAndWait(client, request.params.database,
                    `Before ${request.body.action === 'drop' ? 'deleting' : 'emptying'} ${plan.tables.length === 1
                        ? plan.tables[0] : `${plan.tables.length} tables`}`)
            }

            await client.runTablePlan(request.params.database, plan)

            return plan
        },
    )

    app.get<{
        Params: TableParams
        Querystring: {
            format?: string
            filters?: string
        }
    }>(
        '/api/c/:connection/db/:database/tables/:table/export',
        async (request, reply) => {
            const { client, structure } = await tableFor(request.params)
            const chosen = rowFormat(request.query.format ?? 'csv')

            return attachment(reply, `${request.params.table}.${chosen}`, contentTypes[chosen])
                .send(client.exportRows(request.params.database, structure, filtersFrom(request.query.filters),
                    chosen))
        },
    )

    app.post<{
        Params: TableParams
        Querystring: {
            confirmed?: string
        }
        Body: Readable
    }>(
        '/api/c/:connection/db/:database/tables/:table/import-csv',
        {
            bodyLimit: uploadLimit,
        },
        async (request) => {
            const { client, structure } = await tableFor(request.params)
            assertWritable(client.config, request.params.database)

            if (request.query.confirmed !== '1') {
                throw new ConfirmationRequired(`Insert the CSV rows into ${request.params.table}?`, 'click', null)
            }

            return {
                inserted: await client.importCsv(request.params.database, structure, uploadedBody(request)),
            }
        },
    )

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/relations', async (request) =>
        (await databaseFor(request.params)).relations(request.params.database))

    app.post<{
        Params: DatabaseParams
        Body: {
            term: string
            exact?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/search',
        async (request) => {
            const term = String(request.body.term ?? '').trim()

            if (term === '') {
                throw new InvalidRequestError('Enter something to search for')
            }

            return (await databaseFor(request.params)).searchDatabase(request.params.database, term,
                request.body.exact === true, config.queryTimeoutSeconds)
        },
    )

    const parserDialects: Record<Engine['kind'], Dialect> = {
        mariadb: 'mysql',
        postgres: 'postgres',
        sqlite: 'sqlite',
    }

    const editableSource = async (client: Engine, database: string, statement: string): Promise<{
        table: string
        primaryKey: string[]
    } | null> => {
        const source = singleTableSelect(statement, parserDialects[client.kind])

        if (source === null) {
            return null
        }

        const sameDatabase = client.kind === 'postgres' || source.schema === null || source.schema === database
        const table = client.kind === 'postgres' && source.schema !== null && source.schema !== 'public'
            ? `${source.schema}.${source.table}`
            : source.table
        const known = sameDatabase
            ? (await client.listTables(database)).find((item) => item.name === table && item.type === 'table')
            : undefined

        if (known === undefined) {
            return null
        }

        const structure = await client.describeTable(database, table)
        const primaryKey = structure.primaryKey
        const columns = source.columns ?? structure.columns.map((column) => column.name)
        const names = new Set(structure.columns.map((column) => column.name))

        return primaryKey.length > 0 && primaryKey.every((column) => columns.includes(column))
            && columns.every((column) => names.has(column))
            ? {
                table,
                primaryKey,
            }
            : null
    }

    app.post<{
        Params: DatabaseParams
        Body: {
            term?: unknown
            replacement?: unknown
            tables?: unknown
            preview?: boolean
            saveState?: boolean
            confirmText?: string
        }
    }>('/api/c/:connection/db/:database/replace', async (request) => {
        const client = await databaseFor(request.params)
        const database = request.params.database
        const wanted = replaceRequest(request.body)

        if (request.body.preview === true) {
            return client.previewReplace(database, wanted, config.queryTimeoutSeconds)
        }

        assertWritable(client.config, database)
        assertTypedConfirmation(database, request.body.confirmText,
            `Every match of the text in ${database} is replaced`)

        if (request.body.saveState === true) {
            await snapshots.saveAndWait(client, database, 'Before find and replace')
        }

        return client.runReplace(database, wanted, config.queryTimeoutSeconds)
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            sql: string
            confirmed?: boolean
            confirmText?: string
        }
    }>(
        '/api/c/:connection/db/:database/query',
        async (request) => {
            const client = await databaseFor(request.params)
            const started = performance.now()
            const sql = String(request.body.sql ?? '')
            const runRequest = {
                database: request.params.database,
                sql,
                confirmed: request.body.confirmed === true,
                confirmText: request.body.confirmText,
            }
            const results = await client.runBatch(runRequest, config.queryTimeoutSeconds, config.resultRowLimit)
            const failed = results.find((result) => result.error !== null)

            for (const result of results) {
                const editable = result.error === null && result.columns.length > 0
                    ? await editableSource(client, request.params.database, result.statement)
                    : null

                if (editable !== null) {
                    result.editable = editable
                }
            }

            store.addHistory({
                connectionId: client.config.id,
                database: request.params.database,
                sql,
                durationMs: Math.round(performance.now() - started),
                rowCount: results.at(-1)?.rowCount ?? null,
                error: failed?.error ?? null,
            })

            return results
        },
    )

    app.post<{
        Params: DatabaseParams
        Querystring: {
            format?: string
        }
        Body: {
            sql: string
        }
    }>(
        '/api/c/:connection/db/:database/query/export',
        async (request, reply) => {
            const client = await databaseFor(request.params)
            const chosen = rowFormat(request.query.format ?? 'csv')
            const statements = splitStatements(String(request.body.sql ?? ''))

            if (statements.length !== 1 || ! isReadStatement(statements[0])) {
                throw new InvalidRequestError('Only a single read statement can be exported')
            }

            const results = await client.runBatch({
                database: request.params.database,
                sql: statements[0],
                confirmed: false,
                confirmText: undefined,
            }, config.queryTimeoutSeconds, Number.MAX_SAFE_INTEGER)
            const [result] = results

            if (result.error !== null) {
                throw new InvalidRequestError(result.error)
            }

            const cell = (value: unknown) => {
                const text = value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)

                return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
            }

            const plain = (value: unknown) => typeof value === 'object' && value !== null
                ? JSON.stringify(value)
                : value
            const lines = {
                json: () => JSON.stringify(result.rows, null, 1),
                csv: () => [result.columns, ...result.rows.map((row) => result.columns.map((column) => row[column]))]
                    .map((values) => values.map(cell).join(',')).join('\n'),
                sql: () => result.rows.map((row) => client.insertStatement('result', result.columns,
                    result.columns.map((column) => plain(row[column])))).join('\n'),
            }
            const body = lines[chosen]()

            return attachment(reply, `result.${chosen}`, contentTypes[chosen]).send(body)
        },
    )

    app.get<{
        Params: DatabaseParams
        Querystring: {
            search?: string
            favorites?: string
        }
    }>(
        '/api/c/:connection/db/:database/history',
        async (request) => store.listHistory(request.params.connection, request.params.database,
            request.query.search ?? '', request.query.favorites === '1'),
    )

    app.post<{
        Params: {
            connection: string
            id: string
        }
        Body: {
            favorite: boolean
        }
    }>(
        '/api/c/:connection/history/:id/favorite',
        async (request) => {
            store.setFavorite(request.params.connection, Number(request.params.id), request.body.favorite === true)

            return {
                ok: true,
            }
        },
    )

    const sidebarOwner = (): string => currentViewer()?.name ?? ''

    const assertConnection = (id: string): void => {
        if (! engines.has(id)) {
            throw new NotFound(`Connection ${id} is not configured`)
        }
    }

    const viewPlace = (params: TableParams) => ({
        connectionId: params.connection,
        database: params.database,
        table: params.table,
    })

    const presentView = (view: TableView) => ({
        ...view,
        mine: view.owner === sidebarOwner(),
        editable: view.owner === sidebarOwner() || isAdmin(currentViewer()),
    })

    const checkedViewState = (value: unknown, columns: string[]): TableViewState => {
        const state = viewState(value)
        const known = new Set(columns)
        const unknown = [
            ...state.filters.map((filter) => filter.column),
            ...state.sort === null ? [] : [state.sort],
            ...state.hidden,
        ].find((column) => ! known.has(column))

        if (unknown !== undefined) {
            throw new InvalidRequestError(`Unknown column ${unknown}`)
        }

        return state
    }

    const uniqueViewName = (params: TableParams, owner: string, value: unknown, except: number | null): string => {
        const name = viewName(value)

        if (store.hasTableViewNamed(viewPlace(params), owner, name, except)) {
            throw new ConflictError(`You already have a view named ${name}`)
        }

        return name
    }

    const editableView = (params: TableParams & {
        id: string
    }): TableView => {
        const view = store.tableView(viewPlace(params), Number(params.id))

        if (view === null || (! view.shared && view.owner !== sidebarOwner())) {
            throw new NotFoundError('The view does not exist')
        }

        if (! presentView(view).editable) {
            throw new AccessError(`Only ${view.owner} or an admin can change the view ${view.name}`)
        }

        return view
    }

    app.get<{
        Params: TableParams
    }>('/api/c/:connection/db/:database/tables/:table/views', async (request) => {
        await tableFor(request.params)

        return store.tableViews(viewPlace(request.params), sidebarOwner()).map(presentView)
    })

    app.post<{
        Params: TableParams
        Body: {
            name?: unknown
            shared?: unknown
            state?: unknown
        }
    }>('/api/c/:connection/db/:database/tables/:table/views', async (request) => {
        const { structure } = await tableFor(request.params)
        const body = request.body ?? {}
        const name = uniqueViewName(request.params, sidebarOwner(), body.name, null)
        const id = store.addTableView(viewPlace(request.params), {
            name,
            owner: sidebarOwner(),
            shared: body.shared === true,
            state: checkedViewState(body.state, structure.columns.map((column) => column.name)),
        })

        return presentView(store.tableView(viewPlace(request.params), id) as TableView)
    })

    app.put<{
        Params: TableParams & {
            id: string
        }
        Body: {
            name?: unknown
            shared?: unknown
            state?: unknown
        }
    }>('/api/c/:connection/db/:database/tables/:table/views/:id', async (request) => {
        const { structure } = await tableFor(request.params)
        const view = editableView(request.params)
        const body = request.body ?? {}
        store.updateTableView(view.id, {
            name: body.name === undefined ? view.name : uniqueViewName(request.params, view.owner, body.name, view.id),
            shared: body.shared === undefined ? view.shared : body.shared === true,
            state: body.state === undefined
                ? view.state
                : checkedViewState(body.state, structure.columns.map((column) => column.name)),
        })

        return presentView(store.tableView(viewPlace(request.params), view.id) as TableView)
    })

    app.delete<{
        Params: TableParams & {
            id: string
        }
    }>('/api/c/:connection/db/:database/tables/:table/views/:id', async (request) => {
        await tableFor(request.params)
        store.deleteTableView(editableView(request.params).id)

        return {
            ok: true,
        }
    })

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/sidebar', async (request) => {
        assertConnection(request.params.connection)

        return store.readSidebar(sidebarOwner(), request.params.connection)
    })

    app.put<{
        Params: {
            connection: string
        }
        Body: unknown
    }>('/api/c/:connection/sidebar', async (request) => {
        assertConnection(request.params.connection)
        const current = store.readSidebar(sidebarOwner(), request.params.connection)
        const layout = normalizeLayout(request.body, current.opened)
        store.writeSidebar(sidebarOwner(), request.params.connection, layout)

        return layout
    })

    app.post<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/opened', async (request) => {
        assertConnection(request.params.connection)
        const current = store.readSidebar(sidebarOwner(), request.params.connection)
        const layout = markOpened(current, request.params.database, new Date().toISOString())
        store.writeSidebar(sidebarOwner(), request.params.connection, layout)

        return {
            opened: layout.opened,
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            sql: string
            analyze?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/advisor',
        async (request) => (await databaseFor(request.params)).advise({
            database: request.params.database,
            sql: String(request.body.sql ?? ''),
            analyze: request.body.analyze === true,
        }, config.queryTimeoutSeconds, config.fullScanThreshold),
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            sql: string
            analyze?: boolean
            includeValues?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/ai/context',
        async (request) => buildContext(await databaseFor(request.params), {
            database: request.params.database,
            sql: String(request.body.sql ?? ''),
            analyze: request.body.analyze === true,
            includeValues: request.body.includeValues === true,
        }, config.queryTimeoutSeconds, config.fullScanThreshold),
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            context: string
            messages: ChatTurn[]
        }
    }>(
        '/api/c/:connection/db/:database/ai/ask',
        async (request, reply) => {
            const client = await databaseFor(request.params)
            const ai = config.ai

            if (ai === null || ! client.config.ai) {
                throw new AiUnavailable(`AI is not turned on for ${client.config.label}`)
            }

            if (ai.problem !== null) {
                throw new AiUnavailable(`AI is not available: ${ai.problem}`)
            }

            const context = String(request.body.context ?? '')
            const turns = Array.isArray(request.body.messages) ? request.body.messages : []
            const valid = turns.length > 0 && turns.length % 2 === 1 && turns.every((turn, index) =>
                turn.role === (index % 2 === 0 ? 'user' : 'assistant')
                && typeof turn.content === 'string' && turn.content.trim() !== '')

            if (context.trim() === '' || ! valid) {
                throw new InvalidRequestError('Send the context and a question')
            }

            const controller = new AbortController()
            reply.raw.on('close', () => controller.abort())
            const lines = async function* () {
                for await (const event of askClaude(ai, context, turns.map((turn) => ({
                    role: turn.role,
                    content: turn.content,
                })), controller.signal)) {
                    yield `${JSON.stringify(event)}\n`
                }
            }

            return reply.type('application/x-ndjson').header('cache-control', 'no-store').send(Readable.from(lines()))
        },
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            sql: string
            indexSql: string
            measure?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/advisor/try',
        async (request) => {
            const client = await databaseFor(request.params)
            assertWritable(client.config, request.params.database)
            const query = {
                database: request.params.database,
                sql: String(request.body.sql ?? ''),
            }
            let measureError: string | null = null
            const explainOnly = async (): Promise<Measured> => ({
                report: await client.advise({
                    ...query,
                    analyze: false,
                }, config.queryTimeoutSeconds, config.fullScanThreshold),
                measurement: null,
            })
            const measured = async (): Promise<Measured> => {
                if (request.body.measure !== true || measureError !== null) {
                    return explainOnly()
                }

                try {
                    return await measureQuery(client, query, config.queryTimeoutSeconds, config.fullScanThreshold)
                } catch (failure) {
                    measureError = (failure as Error).message

                    return explainOnly()
                }
            }

            const before = await measured()
            const tried = await client.tryIndex(request.params.database, String(request.body.indexSql ?? ''))
            const after = await measured()

            return {
                ...tried,
                report: after.report,
                before: before.measurement,
                after: after.measurement,
                measureError,
            }
        },
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            sql: string
            rewrite: string
        }
    }>(
        '/api/c/:connection/db/:database/advisor/check-rewrite',
        async (request) => checkRewrite(await databaseFor(request.params), request.params.database,
            String(request.body.sql ?? ''), String(request.body.rewrite ?? ''), config.queryTimeoutSeconds),
    )

    const queryCollector = createQueryCollector({
        stats: store.queryStats,
        clients: () => clients,
        recording: async (id) => (await engines.get(id)?.slowLog.status())?.recording === true,
    })
    queryCollector.start()
    app.addHook('onClose', queryCollector.stop)
    registerMigrationRoutes(app, {
        databaseFor,
        collectedKeys: (connection, database) => store.queryStats.patternKeys(connection, database,
            new Date(Date.now() - 30 * 86400000).toISOString()),
    })
    registerQueryStatsRoutes(app, {
        databaseFor,
        stats: store.queryStats,
        collector: queryCollector,
    })

    const stateBefore = async (engine: Engine, database: string, baseline: Baseline | null) => {
        if (baseline === null) {
            return null
        }

        const state = (await engine.states.list())
            .filter((item) => item.sourceDatabase === database && item.complete && item.createdAt <= baseline.createdAt)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]

        return state === undefined ? null : {
            id: state.id,
            name: state.name,
            createdAt: state.createdAt,
        }
    }

    const baselineOf = (params: DatabaseParams): Baseline | null =>
        store.readQueryBaseline(params.connection, params.database)?.data as Baseline | undefined ?? null

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/query-check', async (request) => {
        const engine = await databaseFor(request.params)
        const saved = store.readQueryBaseline(request.params.connection, request.params.database)
        const baseline = saved?.data as Baseline | undefined ?? null

        return {
            baseline,
            report: saved?.report ?? null,
            candidates: collectQueries(store.listHistory(request.params.connection, request.params.database, '',
                false), engine.kind),
            stateBefore: await stateBefore(engine, request.params.database, baseline),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            queries?: string[]
        }
    }>('/api/c/:connection/db/:database/query-check/baseline', async (request) => {
        const engine = await databaseFor(request.params)
        const given = request.body?.queries
        const queries = Array.isArray(given)
            ? givenQueries(given.map(String))
            : collectQueries(store.listHistory(request.params.connection, request.params.database, '', false),
                engine.kind)

        if (queries.length === 0) {
            throw new InvalidRequestError('There is nothing to measure yet: run some SELECT queries in the query '
                + 'editor or mark them as favourites, or give the queries to measure')
        }

        const baseline: Baseline = {
            createdAt: new Date().toISOString(),
            queries: (await measureSet(engine, request.params.database, queries, config.queryTimeoutSeconds,
                config.fullScanThreshold)).map((item) => item.measurement),
        }
        store.writeQueryBaseline(request.params.connection, request.params.database, baseline)

        return {
            baseline,
            stateBefore: await stateBefore(engine, request.params.database, baseline),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            threshold?: number
            minMs?: number
        }
    }>('/api/c/:connection/db/:database/query-check/compare', async (request) => {
        const engine = await databaseFor(request.params)
        const options = checkOptions(request.body?.threshold, request.body?.minMs)
        const baseline = baselineOf(request.params)

        if (baseline === null) {
            throw new InvalidRequestError(`Measure the queries of ${request.params.database} before the migration `
                + 'first')
        }

        const report = compareSets(baseline, await measureSet(engine, request.params.database, baseline.queries,
            config.queryTimeoutSeconds, config.fullScanThreshold), options)
        store.writeQueryReport(request.params.connection, request.params.database, report)

        return {
            report,
            stateBefore: await stateBefore(engine, request.params.database, baseline),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            table: string
            indexName: string
        }
    }>(
        '/api/c/:connection/db/:database/advisor/drop-index',
        async (request) => {
            const client = await databaseFor(request.params)
            assertWritable(client.config, request.params.database)
            await client.dropIndex(request.params.database, String(request.body.table),
                String(request.body.indexName))

            return {
                ok: true,
            }
        },
    )

    const compression = (value: unknown): Compression => value === 'zstd' || value === 'none' ? value : 'gzip'

    const extension = (value: Compression): string => value === 'gzip' ? '.gz' : value === 'zstd' ? '.zst' : ''

    app.get<{
        Params: DatabaseParams
        Querystring: {
            compression?: string
            content?: string
            table?: string | string[]
        }
    }>(
        '/api/c/:connection/db/:database/export',
        async (request, reply) => {
            const client = await databaseFor(request.params)
            const chosen = compression(request.query.compression)
            const stamp = new Date().toISOString().replace(/[:.]/g, '-')
            const content = request.query.content ?? 'all'

            if (content !== 'all' && content !== 'structure' && content !== 'data') {
                throw new InvalidRequestError('content must be all, structure or data')
            }

            const wanted = request.query.table === undefined ? null : [request.query.table].flat()
            const known = wanted === null ? [] : await client.listTables(request.params.database)
            const tables = wanted === null ? null : [...new Set(wanted)].map((name) => {
                const table = known.find((item) => item.name === name)

                if (table === undefined || name.startsWith('-')) {
                    throw new NotFoundError(`Table ${name} does not exist`)
                }

                return table
            })
            const single = tables?.length === 1 ? `-${tables[0].name}` : ''
            const suffix = `${content === 'all' ? '' : `-${content}`}${single}`

            return attachment(reply, `${request.params.database}${suffix}-${stamp}.sql${extension(chosen)}`,
                'application/octet-stream').send(client.dumpDatabase(request.params.database, chosen, {
                content,
                tables,
            }))
        },
    )

    type ImportOptions = {
        name: string
        saveState: boolean
        anonymize: boolean
        rulesFile: RulesFile | null
        anonymizedState: boolean
    }

    const importInto = async (
        client: Engine,
        database: string,
        body: Readable,
        onProgress: (progress: ImportProgress) => void,
        options: ImportOptions,
    ) => {
        const named = options.name === '' ? '' : ` of ${options.name.slice(0, 80)}`

        if (options.saveState) {
            onProgress({
                bytes: 0,
                table: null,
                tables: 0,
                step: 'saving',
            })
            await snapshots.saveAndWait(client, database, `Before import${named}`)
        }

        if (! options.anonymize) {
            return client.importSql(database, body, onProgress)
        }

        const resolve: RuleResolver = (columns, samples) => resolveRules(columns, samples, options.rulesFile)
        const imported = client.importAnonymized === undefined
            ? await importThenAnonymize(client, database, body, onProgress, resolve)
            : await client.importAnonymized(database, body, onProgress, resolve)

        if (! options.anonymizedState) {
            return imported
        }

        const saved = await snapshots.wait(snapshots.save(client, database, `Anonymized import${named}`, ''))

        return {
            ...imported,
            stateSaved: saved.state === 'done',
            stateError: saved.error,
        }
    }

    const emptyProgress: ImportProgress = {
        bytes: 0,
        table: null,
        tables: 0,
    }

    const progressOf = (importId: string) => (progress: ImportProgress) => imports.set(importId, {
        ...progress,
        state: 'running',
    })

    const startImport = (importId: string, job: () => Promise<unknown>, onFailure: () => void) => {
        imports.set(importId, {
            ...emptyProgress,
            state: 'running',
        })
        job().then((result) => {
            imports.set(importId, {
                ...imports.get(importId) ?? emptyProgress,
                state: 'done',
                result,
            })
        }, (failure: Error & {
            sqlMessage?: string
        }) => {
            onFailure()
            imports.set(importId, {
                ...imports.get(importId) ?? emptyProgress,
                state: 'failed',
                error: failure.sqlMessage ?? errorMessage(failure),
            })
        }).finally(() => setTimeout(() => imports.delete(importId), 3600 * 1000))

        return {
            importId,
        }
    }

    const anonymizeOption = (client: Engine, wanted: boolean): boolean => {
        if (wanted && ! client.features.anonymize) {
            throw new InvalidRequestError(`Anonymizing is not available for ${client.label}`)
        }

        return wanted
    }

    app.post<{
        Params: DatabaseParams
        Body: Readable
    }>(
        '/api/c/:connection/db/:database/import',
        {
            bodyLimit: uploadLimit,
        },
        async (request) => {
            const client = await databaseFor(request.params)
            assertWritable(client.config, request.params.database)
            const confirm = request.headers['x-strata-confirm']
            assertTypedConfirmation(request.params.database, typeof confirm === 'string' ? confirm : undefined,
                `Importing runs every statement of the file in ${request.params.database}`)

            const importId = request.headers['x-strata-import-id']
            const uploadId = request.headers['x-strata-upload']
            const file = request.headers['x-strata-file-name']
            const anonymize = anonymizeOption(client, request.headers['x-strata-anonymize'] === '1')
            const rulesId = request.headers['x-strata-anonymize-rules']
            const name = typeof uploadId === 'string'
                ? uploads.nameOf(uploadId, uploader())
                : typeof file === 'string' ? decodeHeader(file) : ''
            const body = uploadedBody(request)
            const options: ImportOptions = {
                name,
                saveState: request.headers['x-strata-save-state'] === '1',
                anonymize,
                rulesFile: anonymize && typeof rulesId === 'string' && rulesId !== '' ? rulesFiles.get(rulesId) : null,
                anonymizedState: request.headers['x-strata-anonymized-state'] === '1',
            }

            if (typeof uploadId !== 'string' || typeof importId !== 'string') {
                try {
                    return await importInto(client, request.params.database, body,
                        typeof importId === 'string' ? progressOf(importId) : () => undefined, options)
                } finally {
                    if (typeof importId === 'string') {
                        setTimeout(() => imports.delete(importId), 60000)
                    }
                }
            }

            return startImport(importId, () => importInto(client, request.params.database, body,
                progressOf(importId), options), () => body.destroy())
        },
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            source?: unknown
            sourceDatabase?: unknown
            confirmText?: string
            saveState?: boolean
            anonymize?: boolean
            anonymizedState?: boolean
            importId?: unknown
        }
    }>('/api/c/:connection/db/:database/pull', async (request) => {
        const client = await databaseFor(request.params)
        const database = request.params.database
        assertWritable(client.config, database)
        const sourceId = String(request.body.source ?? '')
        const sourceDatabase = String(request.body.sourceDatabase ?? '')
        const importId = String(request.body.importId ?? '')

        if (roleOf(currentViewer(), sourceId) === null) {
            throw new NotFound(`Connection ${sourceId} is not configured`)
        }

        const source = await databaseFor({
            connection: sourceId,
            database: sourceDatabase,
        })

        if (source.kind !== client.kind) {
            throw new InvalidRequestError(`${source.label} is ${source.kind} and ${client.label} is ${client.kind}; `
                + 'a database can only be copied between servers of the same kind')
        }

        if (sourceId === request.params.connection && sourceDatabase === database) {
            throw new InvalidRequestError('Choose a database other than the one you copy into')
        }

        if (! /^[\w-]{8,64}$/.test(importId)) {
            throw new InvalidRequestError('importId is missing')
        }

        assertTypedConfirmation(database, request.body.confirmText,
            `Everything in ${database} is replaced by ${sourceDatabase} from ${source.config.label}`)

        const anonymize = anonymizeOption(client, request.body.anonymize === true)
        const current = (await client.listDatabases()).find((item) => item.name === database)?.collation ?? null
        const collation = (await client.listCollations()).some((item) => item.name === current) ? current : null
        const onProgress = progressOf(importId)
        let dump: Readable | null = null
        const name = `${sourceDatabase} from ${source.config.label}`
        const copy = async () => {
            if (request.body.saveState === true) {
                onProgress({
                    ...emptyProgress,
                    step: 'saving',
                })
                await snapshots.saveAndWait(client, database, `Before copying ${name}`)
            }

            onProgress({
                ...emptyProgress,
                step: 'replacing',
            })
            await client.dropDatabase(database)
            await client.createDatabase(database, collation)
            dump = source.dumpDatabase(sourceDatabase, 'none')

            return importInto(client, database, dump, onProgress, {
                name,
                saveState: false,
                anonymize,
                rulesFile: null,
                anonymizedState: request.body.anonymizedState === true,
            })
        }

        return startImport(importId, copy, () => dump?.destroy())
    })

    app.post<{
        Body: {
            name?: unknown
            size?: unknown
        }
    }>('/api/uploads', async (request) => ({
        ...uploads.create(uploader(), String(request.body.name ?? ''), Number(request.body.size)),
        chunkBytes,
    }))

    app.put<{
        Params: {
            id: string
        }
        Querystring: {
            offset?: string
        }
        Body: Readable
    }>(
        '/api/uploads/:id',
        {
            bodyLimit: chunkBytes + 1024,
        },
        async (request) => uploads.append(request.params.id, uploader(), Number(request.query.offset),
            request.body),
    )

    app.get<{
        Params: {
            id: string
        }
    }>('/api/uploads/:id', async (request) => uploads.status(request.params.id, uploader()))

    app.delete<{
        Params: {
            id: string
        }
    }>('/api/uploads/:id', async (request) => {
        uploads.remove(request.params.id, uploader())

        return {
            ok: true,
        }
    })

    app.get<{
        Params: {
            id: string
        }
    }>('/api/imports/:id', async (request) => imports.get(request.params.id) ?? {
        bytes: 0,
        table: null,
        tables: 0,
    })

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/migrations', async (request) => ({
        log: await readMigrations(await databaseFor(request.params), request.params.database,
            config.queryTimeoutSeconds),
    }))

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/snapshots', async (request) =>
        snapshots.overview(await databaseFor(request.params), request.params.database))

    app.post<{
        Params: DatabaseParams
        Body: {
            name?: string
            note?: string
        }
    }>(
        '/api/c/:connection/db/:database/snapshots',
        async (request) => ({
            operationId: snapshots.save(await databaseFor(request.params), request.params.database,
                String(request.body?.name ?? ''), String(request.body?.note ?? '')),
        }),
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            branch?: string
            from?: string
            confirmText?: string
        }
    }>(
        '/api/c/:connection/db/:database/branch',
        async (request) => snapshots.switchBranch(await databaseFor(request.params), request.params.database,
            String(request.body?.branch ?? ''), request.body?.from?.trim() || null, request.body?.confirmText),
    )

    app.post<{
        Params: DatabaseParams & {
            id: string
        }
        Body: {
            confirmText?: string
            confirmed?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/snapshots/:id/restore',
        async (request) => ({
            operationId: await snapshots.restore(await databaseFor(request.params), request.params.database,
                request.params.id, request.body?.confirmText, request.body?.confirmed === true),
        }),
    )

    app.post<{
        Params: DatabaseParams
    }>(
        '/api/c/:connection/db/:database/migration-trial',
        async (request) => ({
            operationId: snapshots.saveBeforeTrial(await databaseFor(request.params), request.params.database),
        }),
    )

    app.post<{
        Params: DatabaseParams & {
            id: string
        }
        Body: {
            confirmed?: boolean
        }
    }>(
        '/api/c/:connection/db/:database/snapshots/:id/delete',
        async (request) => {
            await snapshots.remove(await databaseFor(request.params), request.params.database, request.params.id,
                request.body?.confirmed === true)

            return {
                ok: true,
            }
        },
    )

    app.get<{
        Params: DatabaseParams & {
            id: string
        }
        Querystring: {
            against?: string
        }
    }>(
        '/api/c/:connection/db/:database/snapshots/:id/compare',
        async (request) => snapshots.compare(await databaseFor(request.params), request.params.database,
            request.params.id, request.query.against ?? null),
    )

    app.get<{
        Params: DatabaseParams & {
            id: string
        }
    }>(
        '/api/c/:connection/db/:database/snapshots/:id/export',
        async (request, reply) => {
            const client = await databaseFor(request.params)
            const snapshot = (await client.states.list()).find((item) => item.id === request.params.id
                && item.sourceDatabase === request.params.database)

            if (snapshot === undefined) {
                throw new NotFound(`Saved state ${request.params.id} does not exist`)
            }

            return attachment(reply, `${request.params.database}-${snapshot.name}.sql.gz`, 'application/octet-stream')
                .send(client.dumpDatabase(snapshot.storageDatabase, 'gzip'))
        },
    )

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/sessions', async (request) =>
        snapshots.sessions(await databaseFor(request.params), request.params.database))

    app.get<{
        Params: {
            id: string
        }
    }>('/api/operations/:id', async (request) => {
        const operation = snapshots.operation(request.params.id)
        assertOperationAccess(operation.connectionId, false)

        return operation
    })

    app.post<{
        Params: {
            id: string
        }
    }>('/api/operations/:id/cancel', async (request) => {
        assertOperationAccess(snapshots.operation(request.params.id).connectionId, true)
        snapshots.cancel(request.params.id)

        return {
            ok: true,
        }
    })

    app.post<{
        Params: {
            connection: string
            id: string
        }
    }>(
        '/api/c/:connection/operations/:id/recover',
        async (request) => snapshots.recover(clientFor(request.params.connection), request.params.id),
    )

    app.post<{
        Params: DatabaseParams
        Body: {
            target?: string
        }
    }>('/api/c/:connection/db/:database/duplicate', async (request) => {
        const engine = await databaseFor(request.params)

        return {
            operationId: snapshots.duplicate(engine, request.params.database, validName(request.body?.target, engine),
                null),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            target?: string
            confirmText?: string
        }
    }>('/api/c/:connection/db/:database/rename', async (request) => {
        const engine = await databaseFor(request.params)
        const target = validName(request.body?.target, engine)
        await snapshots.rename(engine, request.params.database, target,
            request.body?.confirmText)
        store.renameInSidebars(request.params.connection, request.params.database, target)
        store.renameInTableViews(request.params.connection, request.params.database, target)

        return {
            name: target,
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            saveState?: boolean
            preview?: boolean
            confirmText?: string
        }
    }>('/api/c/:connection/db/:database/drop', async (request) => {
        const client = await databaseFor(request.params)
        const database = request.params.database
        assertWritable(client.config, database)

        if (request.body?.preview === true) {
            return {
                sql: client.dropDatabaseSql(database),
            }
        }

        assertTypedConfirmation(database, request.body?.confirmText,
            `This deletes the database ${database} with all its tables`)

        if (request.body.saveState === true) {
            await snapshots.saveAndWait(client, database, 'Before deleting the database')
        }

        const sql = await client.dropDatabase(database)
        store.renameInSidebars(request.params.connection, database, null)
        store.renameInTableViews(request.params.connection, database, null)

        return {
            sql,
        }
    })

    const samplesOf = async (engine: Engine, database: string): Promise<{
        columns: Map<string, Column[]>
        samples: ColumnSamples
    }> => {
        const columns = await engine.listColumns(database)

        return {
            columns,
            samples: await engine.sampleColumns(database, sampledColumns(columns)),
        }
    }

    const validRules = (value: unknown): SourcedRule[] => {
        if (
            ! Array.isArray(value)
            || value.some((rule: Partial<SourcedRule> | null) => rule === null
                || typeof rule.table !== 'string'
                || typeof rule.column !== 'string'
                || ! anonymizeRules.includes(rule.rule as AnonymizeRule)
                || ! ruleSources.includes(rule.source as RuleSource))
        ) {
            throw new InvalidRequestError('Unknown anonymization rule')
        }

        return (value as SourcedRule[]).map(({ table, column, rule, source }) => ({
            table,
            column,
            rule,
            source,
        }))
    }

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/anonymize', async (request) => {
        const engine = await databaseFor(request.params)
        const { columns, samples } = await samplesOf(engine, request.params.database)
        const detected = detectColumns(columns, samples)

        return {
            rules: anonymizeRules,
            detected,
            suspects: findSuspects(columns, samples, detected),
            fileName: rulesFileName,
            columns: [...columns.entries()].flatMap(([table, items]) => items
                .filter((column) => ! column.generated)
                .map((column) => ({
                    table,
                    column: column.name,
                    columnType: column.columnType,
                }))),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            text?: unknown
        }
    }>('/api/c/:connection/db/:database/anonymize/rules-file', async (request) => {
        const file = parseRulesFile(String(request.body?.text ?? ''))
        const engine = await databaseFor(request.params)
        const { columns, samples } = await samplesOf(engine, request.params.database)
        const { rules, missing, kept } = resolveRules(columns, samples, file)

        return {
            rules,
            missing,
            kept,
            suspects: findSuspects(columns, samples, [...rules, ...kept]),
        }
    })

    app.post<{
        Body: {
            text?: unknown
        }
    }>('/api/anonymize-rules', async (request) => ({
        id: rulesFiles.add(String(request.body?.text ?? '')),
    }))

    app.post<{
        Params: DatabaseParams
        Body: {
            target?: string
            rules?: unknown
            missing?: ColumnRule[]
            kept?: ColumnName[]
            saveState?: boolean
        }
    }>('/api/c/:connection/db/:database/anonymize', async (request) => {
        const rules = validRules(request.body?.rules ?? [])
        const engine = await databaseFor(request.params)
        const target = validName(request.body?.target, engine)
        const { columns, samples } = await samplesOf(engine, request.params.database)
        const missing = Array.isArray(request.body?.missing)
            ? request.body.missing.filter((rule) => typeof rule?.table === 'string' && typeof rule.column === 'string')
                .map(({ table, column, rule }) => ({
                    table,
                    column,
                    rule,
                }))
            : []
        const kept = Array.isArray(request.body?.kept)
            ? request.body.kept.filter((item) => typeof item?.table === 'string' && typeof item.column === 'string')
                .map(({ table, column }) => ({
                    table,
                    column,
                }))
            : []

        return {
            operationId: snapshots.duplicate(engine, request.params.database, target, rules, {
                suspects: findSuspects(columns, samples, [...rules, ...kept]),
                missing,
                kept,
            }, request.body?.saveState === true ? `Anonymized copy of ${request.params.database}` : null),
        }
    })

    app.get<{
        Params: {
            connection: string
        }
        Querystring: {
            from?: string
            to?: string
        }
    }>('/api/c/:connection/diff', async (request) => {
        const engine = clientFor(request.params.connection)
        const from = String(request.query.from ?? '')
        const to = String(request.query.to ?? '')

        for (const name of [from, to]) {
            if (! await engine.databaseExists(name)) {
                throw new NotFoundError(`Database ${name} does not exist`)
            }
        }

        return engine.diffSchemas(from, to)
    })

    app.get<{
        Params: DatabaseParams & {
            id: string
            table: string
        }
        Querystring: {
            against?: string
            limit?: string
        }
    }>('/api/c/:connection/db/:database/snapshots/:id/compare/:table', async (request) => {
        const limit = request.query.limit === '0' ? 0 : 100

        return snapshots.compareRows(await databaseFor(request.params), request.params.database, request.params.id,
            request.query.against ?? null, request.params.table, limit)
    })

    app.post<{
        Params: {
            connection: string
        }
        Body: {
            minutes?: number
            confirmed?: boolean
        }
    }>('/api/c/:connection/live/start', async (request) => {
        const engine = clientFor(request.params.connection)

        if (request.body?.confirmed !== true) {
            throw new ConfirmationRequired(engine.live.startNotice, 'click', null)
        }

        await engine.live.start(Number(request.body.minutes ?? 10))

        return engine.live.status(null, 0)
    })

    app.post<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/live/stop', async (request) => {
        const engine = clientFor(request.params.connection)
        assertConnectionWritable(engine)
        await engine.live.stop()

        return {
            ok: true,
        }
    })

    app.get<{
        Params: {
            connection: string
        }
        Querystring: {
            database?: string
        }
    }>('/api/c/:connection/live', async (request) => {
        const engine = clientFor(request.params.connection)

        return {
            ...await engine.live.status(request.query.database === undefined || request.query.database === ''
                ? null
                : request.query.database, 500),
            notice: engine.live.startNotice,
        }
    })

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/slow', async (request) => {
        const engine = clientFor(request.params.connection)

        return {
            ...await engine.slowLog.status(),
            startNotice: engine.slowLog.startNotice,
        }
    })

    app.post<{
        Params: {
            connection: string
        }
        Body: {
            minutes?: number
            thresholdMs?: number
            confirmed?: boolean
        }
    }>('/api/c/:connection/slow/start', async (request) => {
        const engine = clientFor(request.params.connection)

        if (engine.slowLog.startNotice !== null && request.body?.confirmed !== true) {
            throw new ConfirmationRequired(engine.slowLog.startNotice, 'click', null)
        }

        await engine.slowLog.start(Number(request.body?.minutes ?? 10), Number(request.body?.thresholdMs ?? 100))

        return engine.slowLog.status()
    })

    app.post<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/slow/stop', async (request) => {
        const engine = clientFor(request.params.connection)
        assertConnectionWritable(engine)
        await engine.slowLog.stop()

        return engine.slowLog.status()
    })

    app.post<{
        Params: {
            connection: string
        }
        Body: Readable
    }>(
        '/api/c/:connection/slow/file',
        {
            bodyLimit: uploadLimit,
        },
        async (request) => {
            clientFor(request.params.connection)

            return parseSlowLog(uploadedBody(request))
        },
    )

    app.get<{
        Params: DatabaseParams
    }>('/api/c/:connection/db/:database/objects', async (request) => {
        const engine = await databaseFor(request.params)

        return {
            kinds: engine.objectKinds,
            ...await engine.listObjects(request.params.database),
        }
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            change: ObjectChange
            preview?: boolean
            confirmed?: boolean
            confirmText?: string
        }
    }>('/api/c/:connection/db/:database/objects', async (request) => {
        const engine = await databaseFor(request.params)
        assertWritable(engine.config, request.params.database)
        const change = request.body.change
        const { objects } = await engine.listObjects(request.params.database)
        const plan = await engine.planObjectChange(request.params.database, objects, change)

        if (request.body.preview === true) {
            return plan
        }

        if (change.action === 'drop') {
            const name = objects.find((item) => item.kind === change.kind && item.key === change.key)?.name
                ?? change.key

            assertTypedConfirmation(name, request.body.confirmText, `This deletes ${change.kind} ${name}`)
        } else if (request.body.confirmed !== true) {
            throw new ConfirmationRequired(`Run ${plan.sql}?`, 'click', null)
        }

        await engine.runObjectPlan(request.params.database, plan)

        return plan
    })

    app.post<{
        Params: DatabaseParams
        Body: {
            table: CreateTableRequest
            preview?: boolean
            confirmed?: boolean
        }
    }>('/api/c/:connection/db/:database/create-table', async (request) => {
        const engine = await databaseFor(request.params)
        assertWritable(engine.config, request.params.database)
        const plan = await engine.planCreateTable(request.params.database, request.body.table)

        if (request.body.preview === true) {
            return plan
        }

        if (request.body.confirmed !== true) {
            throw new ConfirmationRequired(`Run ${plan.sql}?`, 'click', null)
        }

        await engine.runAlter(request.params.database, plan)

        return plan
    })

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/storage-engines', async (request) => clientFor(request.params.connection).storageEngines())

    app.get<{
        Params: TableParams
    }>('/api/c/:connection/db/:database/tables/:table/maintenance', async (request) =>
        (await tableFor(request.params)).client.maintenanceActions)

    app.post<{
        Params: TableParams
        Body: {
            action: MaintenanceAction
            confirmed?: boolean
        }
    }>('/api/c/:connection/db/:database/tables/:table/maintenance', async (request) => {
        const { client: engine, structure } = await tableFor(request.params)
        const action = request.body.action

        if (action !== 'check') {
            assertWritable(engine.config, request.params.database)
        }

        if (heavyMaintenance.includes(action) && request.body.confirmed !== true) {
            throw new ConfirmationRequired(`Run ${action.toUpperCase()} on ${request.params.table}?`, 'click', null)
        }

        return engine.runMaintenance(request.params.database, structure, action)
    })

    app.post<{
        Params: TableParams
        Body: {
            change: AlterRequest
            preview?: boolean
            confirmed?: boolean
            confirmText?: string
        }
    }>('/api/c/:connection/db/:database/tables/:table/alter', async (request) => {
        const { client: engine, structure } = await tableFor(request.params)
        assertWritable(engine.config, request.params.database)
        const change = request.body.change

        if (change.operation === 'copyTable' && change.database !== undefined) {
            if (typeof change.database !== 'string') {
                throw new InvalidRequestError('database must be a name')
            }

            await databaseFor({
                connection: request.params.connection,
                database: change.database,
            })
            assertWritable(engine.config, change.database)
        }

        const plan = await engine.planAlter(request.params.database, structure, change)

        if (request.body.preview === true) {
            return plan
        }

        if (plan.destructive) {
            assertTypedConfirmation(request.params.table, request.body.confirmText,
                `This removes data from ${request.params.table}`)
        } else if (request.body.confirmed !== true) {
            throw new ConfirmationRequired(`Run ${plan.sql}?`, 'click', null)
        }

        await engine.runAlter(request.params.database, plan)

        return plan
    })

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/catalog', async (request) => clientFor(request.params.connection).catalog())

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/server', async (request) => clientFor(request.params.connection).serverOverview())

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/server/variables', async (request) =>
        clientFor(request.params.connection).serverVariables())

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/server/status', async (request) => clientFor(request.params.connection).serverStatus())

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/server/processes', async (request) => clientFor(request.params.connection).processes())

    app.post<{
        Params: {
            connection: string
            id: string
        }
        Body: {
            connection?: boolean
            confirmed?: boolean
        } | undefined
    }>('/api/c/:connection/server/processes/:id/kill', async (request) => {
        const engine = clientFor(request.params.connection)
        assertConnectionWritable(engine)
        const id = Number(request.params.id)
        const whole = request.body?.connection === true
        const target = (await engine.processes()).find((item) => item.id === id)

        if (target === undefined) {
            throw new NotFoundError(`Process ${request.params.id} has already ended`)
        }

        if (target.own) {
            throw new InvalidRequestError('This is a connection of Strata itself')
        }

        if (request.body?.confirmed !== true) {
            throw new ConfirmationRequired(whole
                ? `Close the connection ${id} of ${target.user}? Its open transaction is rolled back.`
                : `Stop the query of ${id}? The connection stays open.`, 'click', null)
        }

        await engine.killProcess(id, whole)

        return {
            ok: true,
        }
    })

    app.get<{
        Params: {
            connection: string
        }
    }>('/api/c/:connection/server/users', async (request) => {
        const engine = clientFor(request.params.connection)

        if (! engine.features.users) {
            throw new InvalidRequestError(`${engine.config.label} has no database users`)
        }

        return engine.users()
    })

    app.post<{
        Params: {
            connection: string
        }
        Body: Record<string, unknown> | undefined
    }>('/api/c/:connection/server/users', async (request) => {
        const engine = clientFor(request.params.connection)

        if (! engine.features.users) {
            throw new InvalidRequestError(`${engine.config.label} has no database users`)
        }

        assertConnectionWritable(engine)

        const change = userChange(request.body, engine.kind === 'mariadb')
        const database = 'database' in change ? change.database : null

        if (database !== null && ! await engine.databaseExists(database)) {
            throw new NotFoundError(`Database ${database} does not exist`)
        }

        const sql = await engine.changeUser(change, false)

        if (request.body?.preview === true) {
            return {
                sql,
            }
        }

        const label = change.host === null ? change.name : `${change.name}@${change.host}`

        if (change.action === 'drop') {
            if (request.body?.confirmText !== change.name) {
                throw new ConfirmationRequired(`Delete user ${label}? Type the user name to confirm.`, 'typed',
                    change.name)
            }
        } else if (request.body?.confirmed !== true) {
            throw new ConfirmationRequired(`Change user ${label}?`, 'click', null)
        }

        return {
            sql: await engine.changeUser(change, true),
        }
    })

    app.post<{
        Params: {
            connection: string
            id: string
        }
        Body: {
            confirmed?: boolean
        }
    }>('/api/c/:connection/states/:id/delete', async (request) => {
        await snapshots.removeById(clientFor(request.params.connection), request.params.id,
            request.body?.confirmed === true)

        return {
            ok: true,
        }
    })

    const reconfigure = (next: Config): void => {
        const before = new Map(config.connections.map((connection) => [connection.id, JSON.stringify(connection)]))
        const after = new Map(next.connections.map((connection) => [connection.id, JSON.stringify(connection)]))

        for (const [id, engine] of [...engines]) {
            if (after.get(id) !== before.get(id)) {
                engines.delete(id)
                clients.delete(id)
                void engine.close().catch(() => undefined)
            }
        }

        for (const connection of next.connections) {
            if (! engines.has(connection.id)) {
                const engine = createEngine(connection, next.dataDir)
                engines.set(connection.id, engine)

                if (engine.kind === 'mariadb') {
                    clients.set(connection.id, (engine as MariadbEngine).client)
                }
            }
        }

        Object.assign(config, next)
    }

    const settings = options.settings

    if (settings !== undefined) {
        let applying = Promise.resolve()

        registerSettingsRoutes(app, {
            settings: settings.service,
            dataDir: config.dataDir,
            connections: () => config.connections,
            apply: () => {
                applying = applying.catch(() => undefined).then(async () => {
                    const effective = settings.service.effective()

                    reconfigure({
                        ...config,
                        ...effective,
                        connections: await settings.tunnels.prepare(effective.connections),
                    })
                })

                return applying
            },
        })
    }

    if (options.uiDir !== null && existsSync(options.uiDir)) {
        void app.register(fastifyStatic, {
            root: options.uiDir,
            wildcard: false,
        })
        app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
            if (request.method === 'GET' && ! request.url.startsWith('/api/')) {
                return reply.sendFile('index.html')
            }

            return reply.code(404).send({
                error: 'Not found',
            })
        })
    }

    return {
        app,
        engines,
        clients,
        snapshots,
        setupCode: () => setupCode,
        close: async () => {
            await app.close()

            for (const engine of engines.values()) {
                await engine.close()
            }
        },
    }
}
