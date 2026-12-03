import type { FastifyInstance } from 'fastify'
import { AccessError } from '../access.js'
import { checkClaude } from '../ai/assistant.js'
import { currentViewer, isAdmin } from '../auth.js'
import type { ConnectionConfig } from '../config.js'
import { createEngine } from '../drivers/index.js'
import type { Settings } from '../settings.js'
import { prepareConnection, presentedHostKey } from '../tunnel.js'

type IdParams = {
    Params: {
        id: string
    }
}

const withTimeout = <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined

    return Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms)
        }),
    ]).finally(() => clearTimeout(timer))
}

export const registerSettingsRoutes = (app: FastifyInstance, deps: {
    settings: Settings
    dataDir: string
    connections: () => ConnectionConfig[]
    apply: () => Promise<void>
}): void => {
    const { settings } = deps

    const assertAdmin = (): void => {
        if (! isAdmin(currentViewer())) {
            throw new AccessError('Only an administrator may change settings')
        }
    }

    const view = () => {
        const problems = new Map(deps.connections().map((connection) => [connection.id, connection.problem]))
        const current = settings.view()

        return {
            ...current,
            connections: current.connections.map((connection) => ({
                ...connection,
                problem: problems.get(connection.id) ?? null,
            })),
        }
    }

    app.get('/api/settings', async () => {
        assertAdmin()

        return view()
    })

    app.put<{
        Body: unknown
    }>('/api/settings/general', async (request) => {
        assertAdmin()
        settings.updateGeneral(request.body)
        await deps.apply()

        return view()
    })

    app.put<{
        Body: unknown
    }>('/api/settings/ai', async (request) => {
        assertAdmin()
        settings.updateAi(request.body)
        await deps.apply()

        return view()
    })

    app.post<{
        Body: unknown
    }>('/api/settings/ai/test', async (request) => {
        assertAdmin()

        try {
            return {
                ok: true,
                model: await checkClaude(settings.draftAi(request.body)),
                error: null,
            }
        } catch (error) {
            return {
                ok: false,
                model: null,
                error: (error as Error).message,
            }
        }
    })

    app.put<IdParams & {
        Body: {
            ai?: unknown
        } | undefined
    }>('/api/settings/connections/:id/ai', async (request) => {
        assertAdmin()
        settings.setConnectionAi(request.params.id, request.body?.ai)
        await deps.apply()

        return view()
    })

    app.post<{
        Body: unknown
    }>('/api/settings/connections', async (request) => {
        assertAdmin()
        settings.createConnection(request.body)
        await deps.apply()

        return view()
    })

    app.put<IdParams & {
        Body: unknown
    }>('/api/settings/connections/:id', async (request) => {
        assertAdmin()
        settings.updateConnection(request.params.id, request.body)
        await deps.apply()

        return view()
    })

    app.delete<IdParams>('/api/settings/connections/:id', async (request) => {
        assertAdmin()
        settings.deleteConnection(request.params.id)
        await deps.apply()

        return view()
    })

    app.post<{
        Body: {
            id?: unknown
            connection?: unknown
        } | undefined
    }>('/api/settings/connections/test', async (request) => {
        assertAdmin()
        const id = typeof request.body?.id === 'string' ? request.body.id : null
        const draft = settings.draftConnection(request.body?.connection, id)
        const prepared = await prepareConnection(draft)

        try {
            if (prepared.connection.problem !== null) {
                return {
                    ok: false,
                    error: prepared.connection.problem,
                    hostKey: presentedHostKey(prepared.connection.problem),
                    databases: null,
                }
            }

            const engine = createEngine(prepared.connection, deps.dataDir)

            try {
                const databases = await withTimeout(engine.listDatabases(), 15000,
                    'The server did not answer within 15 seconds')

                return {
                    ok: true,
                    error: null,
                    hostKey: null,
                    databases: databases.length,
                }
            } catch (error) {
                return {
                    ok: false,
                    error: (error as Error).message,
                    hostKey: null,
                    databases: null,
                }
            } finally {
                await engine.close().catch(() => undefined)
            }
        } finally {
            await prepared.close()
        }
    })
}
