import ssh2 from 'ssh2'
import {
    aiEfforts,
    parseConfigDocument,
    parseConnection,
    type AccessMode,
    type AiConfig,
    type AiEffort,
    type ConnectionConfig,
    type ConnectionEnvironment,
    type EngineKind,
    type FileConfig,
    type SettingKey,
} from './config.js'
import type { SecretBox } from './secrets.js'
import type { Store } from './store.js'

export type GeneralKey = Exclude<SettingKey, 'ai'>

export const generalLimits: Record<GeneralKey, [number, number]> = {
    queryTimeoutSeconds: [1, 3600],
    resultRowLimit: [1, 100000],
    keepAutoSnapshots: [1, 100],
    fullScanThreshold: [1, 1000000000],
    instantRestoreMiB: [0, 1048576],
}

const generalKeys = Object.keys(generalLimits) as GeneralKey[]

type StoredSsh = {
    host: string
    port: number
    user: string
    privateKey: string
    passphrase: string | null
    hostKey: string | null
}

export type StoredConnection = {
    id: string
    label: string
    engine: EngineKind
    host: string
    port: number | null
    user: string
    database: string
    path: string
    password: string | null
    mode: AccessMode
    environment: ConnectionEnvironment
    writable: string[]
    color: string
    ai: boolean
    ssh: StoredSsh | null
}

type StoredAi = {
    apiKey: string | null
    model: string
    effort: AiEffort
}

export class SettingsError extends Error {
    readonly statusCode = 400
}

export class SettingsLocked extends Error {
    readonly statusCode = 409
}

export const defaultModel = 'claude-opus-5-5'

const text = (value: unknown, field: string, fallback = ''): string => {
    if (value === undefined || value === null) {
        return fallback
    }

    if (typeof value !== 'string') {
        throw new SettingsError(`${field} must be text`)
    }

    return value.trim()
}

const optionalPort = (value: unknown, field: string): number | null => {
    if (value === undefined || value === null || value === '') {
        return null
    }

    if (typeof value !== 'number' || ! Number.isInteger(value) || value < 1 || value > 65535) {
        throw new SettingsError(`${field} must be a number from 1 to 65535`)
    }

    return value
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], field: string, fallback: T): T => {
    if (value === undefined || value === null || value === '') {
        return fallback
    }

    if (! allowed.includes(value as T)) {
        throw new SettingsError(`${field} must be one of ${allowed.join(', ')}`)
    }

    return value as T
}

const record = (value: unknown, field: string): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new SettingsError(`${field} must be an object`)
    }

    return value as Record<string, unknown>
}

const hint = (secret: string): string => secret.length > 8 ? `…${secret.slice(-4)}` : '…'

export const createSettings = (options: {
    source: string
    environment?: string
    store: Store
    box: SecretBox
}) => {
    const { store, box } = options
    const storedConnections = (): StoredConnection[] => store.listConnections() as StoredConnection[]
    const file = parseConfigDocument(options.source, options.environment,
        storedConnections().map((connection) => connection.id))
    const fileIds = new Set(file.connections.map((connection) => connection.id))

    const general = (): Partial<Record<GeneralKey, number>> =>
        (store.readSetting('general') ?? {}) as Partial<Record<GeneralKey, number>>
    const storedAi = (): StoredAi | null => store.readSetting('ai') as StoredAi | null
    const connectionAi = (): Record<string, boolean> =>
        (store.readSetting('connectionAi') ?? {}) as Record<string, boolean>

    const reveal = (sealed: string | null): {
        value: string
        problem: string | null
    } => {
        if (sealed === null) {
            return {
                value: '',
                problem: null,
            }
        }

        try {
            return {
                value: box.open(sealed),
                problem: null,
            }
        } catch (error) {
            return {
                value: '',
                problem: (error as Error).message,
            }
        }
    }

    const toConfig = (stored: StoredConnection, index: number): ConnectionConfig => {
        const password = reveal(stored.password)
        const parsed = parseConnection({
            id: stored.id,
            label: stored.label === '' ? stored.id : stored.label,
            engine: stored.engine,
            host: stored.engine === 'sqlite' ? undefined : stored.host,
            path: stored.engine === 'sqlite' ? stored.path : undefined,
            port: stored.port ?? undefined,
            user: stored.user === '' ? undefined : stored.user,
            database: stored.database,
            password: password.value,
            mode: stored.mode,
            environment: stored.environment,
            writable: stored.writable,
            color: stored.color === '' ? undefined : stored.color,
            ai: stored.ai,
        }, index)

        if (stored.ssh === null) {
            return {
                ...parsed,
                origin: 'app',
                aiFixed: false,
                problem: password.problem,
            }
        }

        const privateKey = reveal(stored.ssh.privateKey)
        const passphrase = reveal(stored.ssh.passphrase)

        return {
            ...parsed,
            origin: 'app',
            aiFixed: false,
            problem: password.problem ?? privateKey.problem ?? passphrase.problem,
            ssh: {
                host: stored.ssh.host,
                port: stored.ssh.port,
                user: stored.ssh.user,
                privateKey: privateKey.value,
                passphrase: stored.ssh.passphrase === null ? undefined : passphrase.value,
                hostKey: stored.ssh.hostKey,
            },
        }
    }

    const appAi = (): AiConfig | null => {
        const ai = storedAi()

        if (ai === null || ai.apiKey === null) {
            return null
        }

        const key = reveal(ai.apiKey)

        return {
            apiKey: key.value,
            model: ai.model,
            effort: ai.effort,
            baseUrl: null,
            problem: key.problem,
        }
    }

    const effective = (): FileConfig => {
        const stored = general()
        const pick = (key: GeneralKey): number => file.fixed.includes(key) ? file[key] : stored[key] ?? file[key]
        const overrides = connectionAi()

        return {
            ...file,
            queryTimeoutSeconds: pick('queryTimeoutSeconds'),
            resultRowLimit: pick('resultRowLimit'),
            keepAutoSnapshots: pick('keepAutoSnapshots'),
            fullScanThreshold: pick('fullScanThreshold'),
            instantRestoreMiB: pick('instantRestoreMiB'),
            ai: file.fixed.includes('ai') ? file.ai : appAi(),
            connections: [
                ...file.connections.map((connection) => connection.aiFixed || overrides[connection.id] === undefined
                    ? connection
                    : {
                        ...connection,
                        ai: overrides[connection.id],
                    }),
                ...storedConnections()
                    .filter((connection) => ! fileIds.has(connection.id))
                    .map((connection, index) => toConfig(connection, file.connections.length + index)),
            ],
        }
    }

    const readSsh = (value: unknown, previous: StoredSsh | null): StoredSsh | null => {
        if (value === undefined || value === null) {
            return null
        }

        const raw = record(value, 'ssh')
        const host = text(raw.host, 'SSH host')
        const user = text(raw.user, 'SSH user')

        if (host === '' || user === '') {
            throw new SettingsError('The SSH tunnel needs a host and a user')
        }

        const hostKey = text(raw.hostKey, 'SSH host key')

        if (hostKey !== '' && ! /^SHA256:[A-Za-z0-9+/]+$/.test(hostKey)) {
            throw new SettingsError('The SSH host key must be a SHA256:… fingerprint')
        }

        const newKey = text(raw.privateKey, 'SSH private key')
        const privateKey = newKey === '' ? previous?.privateKey ?? null : box.seal(`${newKey}\n`)

        if (privateKey === null) {
            throw new SettingsError('The SSH tunnel needs a private key')
        }

        const passphrase = raw.passphrase === undefined
            ? previous?.passphrase ?? null
            : raw.passphrase === null || raw.passphrase === ''
                ? null
                : box.seal(text(raw.passphrase, 'SSH passphrase'))
        const parsedKey = ssh2.utils.parseKey(box.open(privateKey),
            passphrase === null ? undefined : box.open(passphrase))

        if (parsedKey instanceof Error) {
            throw new SettingsError(`The SSH private key cannot be read: ${parsedKey.message}`)
        }

        return {
            host,
            port: optionalPort(raw.port, 'SSH port') ?? 22,
            user,
            privateKey,
            passphrase,
            hostKey: hostKey === '' ? null : hostKey,
        }
    }

    const readConnection = (value: unknown, previous: StoredConnection | null): StoredConnection => {
        const raw = record(value, 'connection')
        const id = previous?.id ?? text(raw.id, 'id')

        if (! /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
            throw new SettingsError('The id may contain only letters, digits, dash and underscore')
        }

        const engine = oneOf(raw.engine === 'mysql' ? 'mariadb' : raw.engine, ['mariadb', 'postgres', 'sqlite'],
            'engine', 'mariadb')
        const sqlite = engine === 'sqlite'
        const color = text(raw.color, 'color')

        if (color !== '' && ! /^#[0-9a-f]{6}$/i.test(color)) {
            throw new SettingsError('The colour must be a #rrggbb value')
        }

        if (raw.writable !== undefined && (! Array.isArray(raw.writable)
            || raw.writable.some((item) => typeof item !== 'string'))) {
            throw new SettingsError('writable must be a list of database name patterns')
        }

        if (raw.ai !== undefined && typeof raw.ai !== 'boolean') {
            throw new SettingsError('ai must be true or false')
        }

        const stored: StoredConnection = {
            id,
            label: text(raw.label, 'label'),
            engine,
            host: sqlite ? '' : text(raw.host, 'host'),
            port: sqlite ? null : optionalPort(raw.port, 'port'),
            user: sqlite ? '' : text(raw.user, 'user'),
            database: engine === 'postgres' ? text(raw.database, 'database') : '',
            path: sqlite ? text(raw.path, 'path') : '',
            password: sqlite
                ? null
                : typeof raw.password === 'string'
                    ? box.seal(raw.password)
                    : previous?.password ?? null,
            mode: oneOf(raw.mode, ['readOnly', 'readWrite'], 'mode', 'readOnly'),
            environment: oneOf(raw.environment, ['local', 'staging', 'production'], 'environment', 'local'),
            writable: ((raw.writable ?? []) as string[]).map((item) => item.trim()).filter((item) => item !== ''),
            color,
            ai: raw.ai === true,
            ssh: sqlite ? null : readSsh(raw.ssh, previous?.ssh ?? null),
        }

        try {
            toConfig(stored, 0)
        } catch (error) {
            throw new SettingsError((error as Error).message.replace(/^Connection [^:]+: /, ''))
        }

        return stored
    }

    const findStored = (id: string): StoredConnection | null =>
        storedConnections().find((connection) => connection.id === id) ?? null

    const assertApp = (id: string): StoredConnection => {
        if (fileIds.has(id)) {
            throw new SettingsLocked('This connection is set in the connections file; change it there')
        }

        const stored = findStored(id)

        if (stored === null) {
            throw new SettingsError(`Connection ${id} does not exist`)
        }

        return stored
    }

    return {
        file,
        effective,
        view: () => {
            const stored = general()
            const ai = storedAi()
            const overrides = connectionAi()
            const key = ai === null || ai.apiKey === null ? null : reveal(ai.apiKey).value

            return {
                general: Object.fromEntries(generalKeys.map((name) => [name, {
                    value: file.fixed.includes(name) ? file[name] : stored[name] ?? file[name],
                    fixed: file.fixed.includes(name),
                    min: generalLimits[name][0],
                    max: generalLimits[name][1],
                }])),
                ai: file.fixed.includes('ai')
                    ? {
                        fixed: true,
                        model: file.ai?.model ?? defaultModel,
                        effort: file.ai?.effort ?? 'high',
                        keySet: file.ai !== null && file.ai.apiKey !== '',
                        keyHint: null,
                        efforts: aiEfforts,
                    }
                    : {
                        fixed: false,
                        model: ai?.model ?? defaultModel,
                        effort: ai?.effort ?? 'high',
                        keySet: key !== null && key !== '',
                        keyHint: key === null || key === '' ? null : hint(key),
                        efforts: aiEfforts,
                    },
                connections: [
                    ...file.connections.map((connection) => ({
                        id: connection.id,
                        label: connection.label,
                        engine: connection.engine,
                        host: connection.engine === 'sqlite' ? '' : connection.host,
                        port: connection.engine === 'sqlite' ? null : connection.port,
                        user: connection.user,
                        database: connection.engine === 'postgres' ? connection.database : '',
                        path: connection.path,
                        mode: connection.mode,
                        environment: connection.environment,
                        writable: connection.writable,
                        color: connection.color,
                        customColor: connection.color,
                        ai: connection.aiFixed ? connection.ai : overrides[connection.id] ?? connection.ai,
                        aiFixed: connection.aiFixed,
                        origin: 'file' as const,
                        passwordSet: connection.password !== '',
                        ssh: connection.ssh === null ? null : {
                            host: connection.ssh.host,
                            port: connection.ssh.port,
                            user: connection.ssh.user,
                            hostKey: connection.ssh.hostKey,
                            keySet: connection.ssh.privateKey !== '',
                            passphraseSet: connection.ssh.passphrase !== undefined,
                        },
                    })),
                    ...storedConnections().map((connection, index) => ({
                        id: connection.id,
                        label: connection.label === '' ? connection.id : connection.label,
                        engine: connection.engine,
                        host: connection.host,
                        port: connection.port,
                        user: connection.user,
                        database: connection.database,
                        path: connection.path,
                        mode: connection.mode,
                        environment: connection.environment,
                        writable: connection.writable,
                        color: connection.color === '' ? toConfig(connection, file.connections.length + index).color
                            : connection.color,
                        customColor: connection.color,
                        ai: connection.ai,
                        aiFixed: false,
                        origin: fileIds.has(connection.id) ? 'shadowed' as const : 'app' as const,
                        passwordSet: connection.password !== null,
                        ssh: connection.ssh === null ? null : {
                            host: connection.ssh.host,
                            port: connection.ssh.port,
                            user: connection.ssh.user,
                            hostKey: connection.ssh.hostKey,
                            keySet: true,
                            passphraseSet: connection.ssh.passphrase !== null,
                        },
                    })),
                ],
            }
        },
        updateGeneral: (value: unknown): void => {
            const raw = record(value, 'settings')
            const next = {
                ...general(),
            }

            for (const name of generalKeys) {
                if (raw[name] === undefined) {
                    continue
                }

                if (file.fixed.includes(name)) {
                    throw new SettingsLocked(`${name} is set in the connections file; change it there`)
                }

                const [min, max] = generalLimits[name]
                const number = raw[name]

                if (typeof number !== 'number' || ! Number.isInteger(number) || number < min || number > max) {
                    throw new SettingsError(`${name} must be a whole number from ${min} to ${max}`)
                }

                next[name] = number
            }

            store.writeSetting('general', next)
        },
        updateAi: (value: unknown): void => {
            if (file.fixed.includes('ai')) {
                throw new SettingsLocked('AI is set in the connections file; change it there')
            }

            const raw = record(value, 'ai')
            const current = storedAi()
            const model = text(raw.model, 'model', current?.model ?? defaultModel)

            if (! /^[\w.:-]{1,100}$/.test(model)) {
                throw new SettingsError('The model must be a model id such as claude-opus-5-5')
            }

            const apiKey = text(raw.apiKey, 'apiKey')

            store.writeSetting('ai', {
                apiKey: raw.clearKey === true ? null : apiKey === '' ? current?.apiKey ?? null : box.seal(apiKey),
                model,
                effort: oneOf(raw.effort, aiEfforts, 'effort', current?.effort ?? 'high'),
            } satisfies StoredAi)
        },
        draftAi: (value: unknown): AiConfig => {
            const raw = record(value, 'ai')
            const apiKey = text(raw.apiKey, 'apiKey')
            const current = file.fixed.includes('ai') ? file.ai : appAi()
            const key = apiKey === '' ? current?.apiKey ?? '' : apiKey

            if (key === '') {
                throw new SettingsError('Enter an API key first')
            }

            return {
                apiKey: key,
                model: text(raw.model, 'model', current?.model ?? defaultModel),
                effort: current?.effort ?? 'high',
                baseUrl: file.fixed.includes('ai') ? file.ai?.baseUrl ?? null : null,
                problem: null,
            }
        },
        setConnectionAi: (id: string, value: unknown): void => {
            if (typeof value !== 'boolean') {
                throw new SettingsError('ai must be true or false')
            }

            const fileConnection = file.connections.find((connection) => connection.id === id)

            if (fileConnection === undefined) {
                const stored = assertApp(id)
                store.saveConnection(id, {
                    ...stored,
                    ai: value,
                })

                return
            }

            if (fileConnection.aiFixed) {
                throw new SettingsLocked('ai is set for this connection in the connections file; change it there')
            }

            store.writeSetting('connectionAi', {
                ...connectionAi(),
                [id]: value,
            })
        },
        createConnection: (value: unknown): string => {
            const stored = readConnection(value, null)

            if (fileIds.has(stored.id) || findStored(stored.id) !== null) {
                throw new SettingsError(`A connection with the id ${stored.id} already exists`)
            }

            store.saveConnection(stored.id, stored)

            return stored.id
        },
        updateConnection: (id: string, value: unknown): void => {
            store.saveConnection(id, readConnection(value, assertApp(id)))
        },
        deleteConnection: (id: string): void => {
            assertApp(id)
            const user = file.users.find((item) => item.access[id] !== undefined)

            if (user !== undefined) {
                throw new SettingsLocked(`User ${user.name} has access to ${id} in the connections file; `
                    + 'remove it there first')
            }

            store.deleteConnection(id)
        },
        draftConnection: (value: unknown, id: string | null): ConnectionConfig => {
            const previous = id === null ? null : findStored(id)
            const stored = readConnection(value, previous)

            return toConfig({
                ...stored,
                id: previous?.id ?? stored.id,
            }, 0)
        },
    }
}

export type Settings = ReturnType<typeof createSettings>
