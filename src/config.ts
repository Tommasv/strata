import { existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { parseSsoProvider, type RawSsoProvider, type SsoProvider } from './sso.js'
import type { SshSettings } from './tunnel.js'

export type AccessMode = 'readOnly' | 'readWrite'

export type EngineKind = 'mariadb' | 'postgres' | 'sqlite'

export type Environment = 'local' | 'production'

export type ConnectionEnvironment = 'local' | 'staging' | 'production'

export type Role = 'read' | 'write'

export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type AiConfig = {
    apiKey: string
    model: string
    effort: AiEffort
    baseUrl: string | null
    problem: string | null
}

export type UserConfig = {
    name: string
    passwordHash: string | null
    access: Record<string, Role>
    admin: boolean
    email: string | null
}

export type SettingKey = 'queryTimeoutSeconds' | 'resultRowLimit' | 'keepAutoSnapshots' | 'fullScanThreshold'
    | 'instantRestoreMiB' | 'ai'

export type ConnectionOrigin = 'file' | 'app'

export type ConnectionConfig = {
    id: string
    label: string
    engine: EngineKind
    host: string
    port: number
    user: string
    database: string
    path: string
    password: string
    mode: AccessMode
    environment: ConnectionEnvironment
    writable: string[]
    color: string
    problem: string | null
    ssh: SshSettings | null
    ai: boolean
    aiFixed: boolean
    origin: ConnectionOrigin
    remote: {
        host: string
        port: number
    } | null
}

export type Config = {
    environment: Environment
    users: UserConfig[]
    sso: SsoProvider[]
    requireSecondFactor: boolean | null
    sessionHours: number
    dataDir: string
    port: number
    listenHost: string
    allowedHosts: string[]
    connections: ConnectionConfig[]
    queryTimeoutSeconds: number
    resultRowLimit: number
    keepAutoSnapshots: number
    fullScanThreshold: number
    instantRestoreMiB: number
    ai: AiConfig | null
    fixed: SettingKey[]
}

export type FileConfig = Omit<Config, 'dataDir' | 'port' | 'listenHost'>

export type RawConnection = {
    id?: unknown
    label?: unknown
    engine?: unknown
    host?: unknown
    port?: unknown
    user?: unknown
    database?: unknown
    path?: unknown
    password?: unknown
    passwordEnv?: unknown
    passwordFile?: unknown
    mode?: unknown
    writable?: unknown
    color?: unknown
    environment?: unknown
    ssh?: unknown
    ai?: unknown
}

type RawSsh = {
    host?: unknown
    port?: unknown
    user?: unknown
    privateKeyFile?: unknown
    passphraseEnv?: unknown
    hostKey?: unknown
}

type RawAi = {
    apiKeyEnv?: unknown
    apiKeyFile?: unknown
    model?: unknown
    effort?: unknown
    baseUrl?: unknown
}

type RawUser = {
    name?: unknown
    passwordHash?: unknown
    access?: unknown
    admin?: unknown
    email?: unknown
}

type RawConfig = {
    environment?: unknown
    users?: unknown
    sessionHours?: unknown
    allowedHosts?: unknown
    queryTimeoutSeconds?: unknown
    resultRowLimit?: unknown
    keepAutoSnapshots?: unknown
    fullScanThreshold?: unknown
    instantRestoreMiB?: unknown
    connections?: unknown
    ai?: unknown
    sso?: unknown
    requireSecondFactor?: unknown
}

const defaultAllowedHosts = ['localhost', '127.0.0.1', '[::1]', '*.localhost']

const palette = ['#2563eb', '#16a34a', '#c2410c', '#9333ea', '#0891b2']

const numberFromEnv = (name: string, fallback: number): number => {
    const value = process.env[name]

    return value === undefined || value === '' ? fallback : Number(value)
}

const stringList = (value: unknown, field: string): string[] => {
    if (value === undefined || value === null) {
        return []
    }

    if (! Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new Error(`${field} must be a list of strings`)
    }

    return value
}

const resolvePassword = (raw: RawConnection): {
    password: string
    problem: string | null
} => {
    if (typeof raw.password === 'string') {
        return {
            password: raw.password,
            problem: null,
        }
    }

    if (typeof raw.passwordEnv === 'string') {
        const value = process.env[raw.passwordEnv]

        return {
            password: value ?? '',
            problem: value === undefined ? `Environment variable ${raw.passwordEnv} is not set` : null,
        }
    }

    if (typeof raw.passwordFile === 'string') {
        if (! existsSync(raw.passwordFile)) {
            return {
                password: '',
                problem: `Password file ${raw.passwordFile} does not exist`,
            }
        }

        return {
            password: readFileSync(raw.passwordFile, 'utf8').trim(),
            problem: null,
        }
    }

    return {
        password: '',
        problem: null,
    }
}

const parseSsh = (raw: unknown, id: string): {
    ssh: SshSettings | null
    problem: string | null
} => {
    if (raw === undefined || raw === null) {
        return {
            ssh: null,
            problem: null,
        }
    }

    const ssh = raw as RawSsh

    if (typeof ssh.host !== 'string' || ssh.host === '' || typeof ssh.user !== 'string' || ssh.user === '') {
        throw new Error(`Connection ${id}: ssh needs host and user`)
    }

    if (typeof ssh.privateKeyFile !== 'string' || ssh.privateKeyFile === '') {
        throw new Error(`Connection ${id}: ssh needs privateKeyFile`)
    }

    if (ssh.hostKey !== undefined && (typeof ssh.hostKey !== 'string' || ! ssh.hostKey.startsWith('SHA256:'))) {
        throw new Error(`Connection ${id}: ssh.hostKey must be a SHA256:… fingerprint`)
    }

    const passphrase = typeof ssh.passphraseEnv === 'string' ? process.env[ssh.passphraseEnv] : undefined
    const settings = {
        host: ssh.host,
        port: typeof ssh.port === 'number' ? ssh.port : 22,
        user: ssh.user,
        privateKey: '',
        passphrase,
        hostKey: typeof ssh.hostKey === 'string' ? ssh.hostKey : null,
    }

    if (! existsSync(ssh.privateKeyFile)) {
        return {
            ssh: settings,
            problem: `SSH key file ${ssh.privateKeyFile} does not exist`,
        }
    }

    return {
        ssh: {
            ...settings,
            privateKey: readFileSync(ssh.privateKeyFile, 'utf8'),
        },
        problem: typeof ssh.passphraseEnv === 'string' && passphrase === undefined
            ? `Environment variable ${ssh.passphraseEnv} is not set`
            : null,
    }
}

export const parseConnection = (raw: RawConnection, index: number): ConnectionConfig => {
    const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : `connection-${index + 1}`

    if (! /^[a-z0-9][a-z0-9_-]*$/i.test(id)) {
        throw new Error(`Connection id "${id}" may contain only letters, digits, dash and underscore`)
    }

    const engine = raw.engine ?? 'mariadb'

    if (! ['mariadb', 'mysql', 'postgres', 'postgresql', 'sqlite'].includes(String(engine))) {
        throw new Error(`Connection ${id}: engine ${String(engine)} is not supported; use mariadb, mysql, postgres `
            + 'or sqlite')
    }

    const postgres = engine === 'postgres' || engine === 'postgresql'
    const sqlite = engine === 'sqlite'

    if (sqlite && (typeof raw.path !== 'string' || raw.path === '')) {
        throw new Error(`Connection ${id}: path to the directory with SQLite files is required`)
    }

    if (! sqlite && (typeof raw.host !== 'string' || raw.host === '')) {
        throw new Error(`Connection ${id}: host is required`)
    }

    const mode = raw.mode ?? 'readOnly'

    if (mode !== 'readOnly' && mode !== 'readWrite') {
        throw new Error(`Connection ${id}: mode must be readOnly or readWrite`)
    }

    if (sqlite && raw.ssh !== undefined) {
        throw new Error(`Connection ${id}: SQLite files are local, ssh is not supported`)
    }

    const environment = raw.environment ?? 'local'

    if (environment !== 'local' && environment !== 'staging' && environment !== 'production') {
        throw new Error(`Connection ${id}: environment must be local, staging or production`)
    }

    if (raw.ai !== undefined && typeof raw.ai !== 'boolean') {
        throw new Error(`Connection ${id}: ai must be true or false`)
    }

    const tunnel = parseSsh(raw.ssh, id)
    const secret = sqlite
        ? {
            password: '',
            problem: null,
        }
        : resolvePassword(raw)

    return {
        id,
        label: typeof raw.label === 'string' ? raw.label : id,
        engine: sqlite ? 'sqlite' : postgres ? 'postgres' : 'mariadb',
        host: sqlite ? String(raw.path) : String(raw.host),
        port: typeof raw.port === 'number' ? raw.port : postgres ? 5432 : sqlite ? 0 : 3306,
        user: typeof raw.user === 'string' ? raw.user : postgres ? 'postgres' : sqlite ? '' : 'root',
        database: typeof raw.database === 'string' && raw.database !== '' ? raw.database : 'postgres',
        path: sqlite ? String(raw.path) : '',
        password: secret.password,
        mode,
        environment,
        writable: stringList(raw.writable, `Connection ${id}: writable`),
        color: typeof raw.color === 'string' ? raw.color : palette[index % palette.length],
        problem: secret.problem ?? tunnel.problem,
        ssh: tunnel.ssh,
        ai: raw.ai === true,
        aiFixed: raw.ai !== undefined,
        origin: 'file',
        remote: null,
    }
}

const parseEnvironment = (value: unknown): Environment => {
    if (value === undefined || value === null || value === '' || value === 'local') {
        return 'local'
    }

    if (value !== 'production') {
        throw new Error('environment must be local or production')
    }

    return value
}

export const aiEfforts: AiEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const readSecret = (envName: unknown, fileName: unknown): {
    value: string
    problem: string | null
} => {
    if (typeof envName === 'string' && envName !== '') {
        const value = process.env[envName]

        return {
            value: value ?? '',
            problem: value === undefined || value === '' ? `Environment variable ${envName} is not set` : null,
        }
    }

    if (typeof fileName === 'string' && fileName !== '') {
        return existsSync(fileName)
            ? {
                value: readFileSync(fileName, 'utf8').trim(),
                problem: null,
            }
            : {
                value: '',
                problem: `API key file ${fileName} does not exist`,
            }
    }

    throw new Error('ai needs apiKeyEnv or apiKeyFile')
}

export const parseAi = (value: unknown): AiConfig | null => {
    if (value === undefined || value === null) {
        return null
    }

    const raw = value as RawAi
    const effort = raw.effort ?? 'high'

    if (! aiEfforts.includes(effort as AiEffort)) {
        throw new Error(`ai.effort must be one of ${aiEfforts.join(', ')}`)
    }

    if (raw.baseUrl !== undefined && (typeof raw.baseUrl !== 'string' || ! /^https?:\/\//.test(raw.baseUrl))) {
        throw new Error('ai.baseUrl must be an http(s) URL')
    }

    const secret = readSecret(raw.apiKeyEnv, raw.apiKeyFile)

    return {
        apiKey: secret.value,
        model: typeof raw.model === 'string' && raw.model !== '' ? raw.model : 'claude-opus-5-5',
        effort: effort as AiEffort,
        baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : null,
        problem: secret.problem,
    }
}

const parseUser = (raw: RawUser, connections: Set<string>): UserConfig => {
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''

    if (! /^[\w.@-]{1,64}$/.test(name)) {
        throw new Error(`User "${name}": the name may contain only letters, digits, dot, @, dash and underscore`)
    }

    if (raw.passwordHash !== undefined && raw.passwordHash !== null && (typeof raw.passwordHash !== 'string'
        || ! raw.passwordHash.startsWith('scrypt$'))) {
        throw new Error(`User ${name}: passwordHash must come from strata hash-password`)
    }

    const email = parseEmail(raw.email, `User ${name}: email`)

    if (raw.admin !== undefined && typeof raw.admin !== 'boolean') {
        throw new Error(`User ${name}: admin must be true or false`)
    }

    if (typeof raw.access !== 'object' || raw.access === null || Array.isArray(raw.access)) {
        throw new Error(`User ${name}: access must map connection ids (or *) to read or write`)
    }

    const access = Object.fromEntries(Object.entries(raw.access).map(([connection, role]) => {
        if (connection !== '*' && ! connections.has(connection)) {
            throw new Error(`User ${name}: connection ${connection} is not configured`)
        }

        if (role !== 'read' && role !== 'write') {
            throw new Error(`User ${name}: the role for ${connection} must be read or write`)
        }

        return [connection, role as Role]
    }))

    return {
        name,
        passwordHash: typeof raw.passwordHash === 'string' ? raw.passwordHash : null,
        access,
        admin: raw.admin === true,
        email,
    }
}

export const parseEmail = (value: unknown, field: string): string | null => {
    if (value === undefined || value === null || value === '') {
        return null
    }

    if (typeof value !== 'string' || ! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
        throw new Error(`${field} must be an e-mail address`)
    }

    return value.trim().toLowerCase()
}

const parseFileSso = (value: unknown, connections: Set<string>): SsoProvider[] => {
    if (value === undefined || value === null) {
        return []
    }

    if (! Array.isArray(value)) {
        throw new Error('sso must be a list')
    }

    const providers = (value as Array<RawSsoProvider & {
        clientSecretEnv?: unknown
        clientSecretFile?: unknown
    }>).map((raw) => {
        const hasSecret = [raw.clientSecretEnv, raw.clientSecretFile].some((item) => typeof item === 'string'
            && item !== '')
        const secret = hasSecret
            ? readSecret(raw.clientSecretEnv, raw.clientSecretFile)
            : {
                value: '',
                problem: 'Set clientSecretEnv or clientSecretFile',
            }

        return parseSsoProvider(raw, secret, 'file', connections)
    })

    if (new Set(providers.map((provider) => provider.id)).size !== providers.length) {
        throw new Error('Sign-in provider ids must be unique')
    }

    return providers
}

const settingKeys: SettingKey[] = ['queryTimeoutSeconds', 'resultRowLimit', 'keepAutoSnapshots', 'fullScanThreshold',
    'instantRestoreMiB', 'ai']

const positiveNumber = (value: unknown, field: string, fallback: number): number => {
    if (value === undefined || value === null) {
        return fallback
    }

    if (typeof value !== 'number' || ! Number.isFinite(value) || value <= 0) {
        throw new Error(`${field} must be a positive number`)
    }

    return value
}

const wholeNumber = (value: unknown, field: string, fallback: number): number => {
    if (value === undefined || value === null) {
        return fallback
    }

    if (typeof value !== 'number' || ! Number.isInteger(value) || value < 0) {
        throw new Error(`${field} must be a whole number from 0`)
    }

    return value
}

export const parseConfigDocument = (
    source: string,
    environmentOverride?: string,
    appConnectionIds: string[] = [],
): FileConfig => {
    const raw = (parse(source) ?? {}) as RawConfig

    if (raw.connections !== undefined && raw.connections !== null && ! Array.isArray(raw.connections)) {
        throw new Error('connections must be a list')
    }

    const connections = ((raw.connections ?? []) as RawConnection[])
        .map((item, index) => parseConnection(item, index))
    const ids = new Set(connections.map((connection) => connection.id))

    if (ids.size !== connections.length) {
        throw new Error('Connection ids must be unique')
    }

    if (raw.users !== undefined && raw.users !== null && ! Array.isArray(raw.users)) {
        throw new Error('users must be a list')
    }

    const environment = parseEnvironment(environmentOverride === undefined || environmentOverride === ''
        ? raw.environment
        : environmentOverride)
    const users = ((raw.users ?? []) as RawUser[]).map((user) => parseUser(user, new Set([...ids,
        ...appConnectionIds])))
    const extraHosts = stringList(raw.allowedHosts, 'allowedHosts')

    const ai = parseAi(raw.ai)

    if (raw.requireSecondFactor !== undefined && raw.requireSecondFactor !== null
        && typeof raw.requireSecondFactor !== 'boolean') {
        throw new Error('requireSecondFactor must be true or false')
    }

    const sso = parseFileSso(raw.sso, new Set([...ids, ...appConnectionIds]))

    if (new Set(users.map((user) => user.name)).size !== users.length) {
        throw new Error('User names must be unique')
    }

    if (environment === 'production' && extraHosts.length === 0) {
        throw new Error('A production Strata needs its public host name in allowedHosts')
    }

    return {
        environment,
        users,
        sso,
        requireSecondFactor: typeof raw.requireSecondFactor === 'boolean' ? raw.requireSecondFactor : null,
        sessionHours: typeof raw.sessionHours === 'number' && raw.sessionHours > 0 ? raw.sessionHours : 12,
        allowedHosts: [...defaultAllowedHosts, ...extraHosts],
        connections,
        queryTimeoutSeconds: positiveNumber(raw.queryTimeoutSeconds, 'queryTimeoutSeconds', 30),
        resultRowLimit: positiveNumber(raw.resultRowLimit, 'resultRowLimit', 1000),
        keepAutoSnapshots: positiveNumber(raw.keepAutoSnapshots, 'keepAutoSnapshots', 5),
        fullScanThreshold: positiveNumber(raw.fullScanThreshold, 'fullScanThreshold', 1000),
        instantRestoreMiB: wholeNumber(raw.instantRestoreMiB, 'instantRestoreMiB', 2048),
        ai,
        fixed: settingKeys.filter((key) => raw[key] !== undefined && raw[key] !== null),
    }
}

export const configFilePath = (): string => process.env.STRATA_CONNECTIONS ?? '/app/data/connections.local.yaml'

export const readConfigFile = (): string => {
    const path = configFilePath()

    return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

export const runtimeSettings = (): Pick<Config, 'dataDir' | 'port' | 'listenHost'> => ({
    dataDir: process.env.STRATA_DATA_DIR ?? '/app/data',
    port: numberFromEnv('STRATA_PORT', 80),
    listenHost: process.env.STRATA_LISTEN_HOST ?? '127.0.0.1',
})
