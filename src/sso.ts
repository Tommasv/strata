import * as oidc from 'openid-client'
import type { Role } from './config.js'

export type SsoType = 'oidc' | 'github'

export type SsoProvider = {
    id: string
    label: string
    type: SsoType
    issuer: string
    clientId: string
    clientSecret: string
    scopes: string
    allowedDomains: string[]
    createUsers: boolean
    newUserAccess: Record<string, Role>
    origin: 'file' | 'app'
    problem: string | null
}

export type SsoProfile = {
    subject: string
    email: string | null
    emailVerified: boolean
    name: string | null
}

export type SsoStart = {
    url: string
    state: string
    verifier: string
    nonce: string
}

export class SsoError extends Error {
    readonly statusCode = 400
}

const idPattern = /^[a-z0-9][a-z0-9-]{0,31}$/

const defaultScopes: Record<SsoType, string> = {
    oidc: 'openid email profile',
    github: 'read:user user:email',
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

export const isLoopbackUrl = (value: string): boolean => {
    try {
        const url = new URL(value)

        return loopbackHosts.has(url.hostname) || url.hostname.endsWith('.localhost')
    } catch {
        return false
    }
}

const urlField = (value: unknown, field: string, fallback: string | null): string => {
    const text = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''

    if (text === '' && fallback !== null) {
        return fallback
    }

    let url: URL

    try {
        url = new URL(text)
    } catch {
        throw new SsoError(`${field} must be a URL`)
    }

    if (url.protocol !== 'https:' && ! (url.protocol === 'http:' && isLoopbackUrl(text))) {
        throw new SsoError(`${field} must use https (http only for localhost)`)
    }

    return text
}

export type RawSsoProvider = {
    id?: unknown
    label?: unknown
    type?: unknown
    issuer?: unknown
    clientId?: unknown
    scopes?: unknown
    allowedDomains?: unknown
    createUsers?: unknown
    newUserAccess?: unknown
}

export const parseSsoProvider = (
    raw: RawSsoProvider,
    secret: {
        value: string
        problem: string | null
    },
    origin: SsoProvider['origin'],
    connections: Set<string>,
): SsoProvider => {
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''

    if (! idPattern.test(id)) {
        throw new SsoError(`Sign-in provider "${id}": the id may contain lowercase letters, digits and dashes`)
    }

    const type = raw.type ?? 'oidc'

    if (type !== 'oidc' && type !== 'github') {
        throw new SsoError(`Sign-in provider ${id}: type must be oidc or github`)
    }

    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : ''

    if (clientId === '') {
        throw new SsoError(`Sign-in provider ${id}: the client id is required`)
    }

    if (raw.allowedDomains !== undefined && raw.allowedDomains !== null && (! Array.isArray(raw.allowedDomains)
        || raw.allowedDomains.some((item) => typeof item !== 'string'))) {
        throw new SsoError(`Sign-in provider ${id}: allowedDomains must be a list of domains`)
    }

    const allowedDomains = ((raw.allowedDomains ?? []) as string[]).map((item) => item.trim().toLowerCase()
        .replace(/^@/, '')).filter((item) => item !== '')

    if (allowedDomains.some((item) => ! /^[a-z0-9.-]+\.[a-z]{2,}$/.test(item))) {
        throw new SsoError(`Sign-in provider ${id}: allowedDomains must hold domains such as example.com`)
    }

    const createUsers = raw.createUsers === true

    if (createUsers && allowedDomains.length === 0) {
        throw new SsoError(`Sign-in provider ${id}: creating users needs allowedDomains, otherwise anyone with an `
            + 'account at the provider could sign in')
    }

    const access = raw.newUserAccess ?? {}

    if (typeof access !== 'object' || access === null || Array.isArray(access)) {
        throw new SsoError(`Sign-in provider ${id}: newUserAccess must map connection ids (or *) to read or write`)
    }

    const newUserAccess = Object.fromEntries(Object.entries(access).map(([connection, role]) => {
        if (connection !== '*' && ! connections.has(connection)) {
            throw new SsoError(`Sign-in provider ${id}: connection ${connection} is not configured`)
        }

        if (role !== 'read' && role !== 'write') {
            throw new SsoError(`Sign-in provider ${id}: the role for ${connection} must be read or write`)
        }

        return [connection, role as Role]
    }))

    const scopes = typeof raw.scopes === 'string' && raw.scopes.trim() !== ''
        ? raw.scopes.trim()
        : defaultScopes[type]

    if (type === 'oidc' && ! scopes.split(/\s+/).includes('openid')) {
        throw new SsoError(`Sign-in provider ${id}: the scopes must include openid`)
    }

    return {
        id,
        label: typeof raw.label === 'string' && raw.label.trim() !== ''
            ? raw.label.trim()
            : type === 'github' ? 'GitHub' : id,
        type,
        issuer: type === 'github'
            ? urlField(raw.issuer, `Sign-in provider ${id}: the GitHub URL`, 'https://github.com')
            : urlField(raw.issuer, `Sign-in provider ${id}: the issuer`, null),
        clientId,
        clientSecret: secret.value,
        scopes,
        allowedDomains,
        createUsers,
        newUserAccess,
        origin,
        problem: secret.problem ?? (secret.value === '' ? 'The client secret is missing' : null),
    }
}

export const domainAllowed = (provider: SsoProvider, email: string | null): boolean => {
    if (provider.allowedDomains.length === 0) {
        return true
    }

    const domain = email?.split('@').at(-1)?.toLowerCase() ?? ''

    return provider.allowedDomains.includes(domain)
}

const githubApi = (issuer: string): string => issuer === 'https://github.com' ? 'https://api.github.com'
    : `${issuer}/api/v3`

type Discovered = {
    config: oidc.Configuration
    at: number
}

export const createSsoClient = (fetchImpl: typeof fetch = fetch) => {
    const discovered = new Map<string, Discovered>()

    const configurationOf = async (provider: SsoProvider): Promise<oidc.Configuration> => {
        const key = `${provider.id}|${provider.issuer}|${provider.clientId}|${provider.clientSecret}`
        const cached = discovered.get(key)

        if (cached !== undefined && Date.now() - cached.at < 3600 * 1000) {
            return cached.config
        }

        const options: oidc.DiscoveryRequestOptions = {
            [oidc.customFetch]: fetchImpl,
            timeout: 10,
            ...isLoopbackUrl(provider.issuer)
                ? {
                    execute: [oidc.allowInsecureRequests],
                }
                : {},
        }
        let config: oidc.Configuration

        try {
            config = await oidc.discovery(new URL(provider.issuer), provider.clientId, provider.clientSecret,
                undefined, options)
        } catch (error) {
            throw new SsoError(`${provider.label} cannot be reached at ${provider.issuer}: ${(error as Error).message}`)
        }

        discovered.set(key, {
            config,
            at: Date.now(),
        })

        return config
    }

    const start = async (provider: SsoProvider, redirectUri: string): Promise<SsoStart> => {
        if (provider.problem !== null) {
            throw new SsoError(`${provider.label}: ${provider.problem}`)
        }

        const verifier = oidc.randomPKCECodeVerifier()
        const challenge = await oidc.calculatePKCECodeChallenge(verifier)
        const state = oidc.randomState()
        const nonce = oidc.randomNonce()

        if (provider.type === 'github') {
            const url = new URL(`${provider.issuer}/login/oauth/authorize`)
            url.search = new URLSearchParams({
                client_id: provider.clientId,
                redirect_uri: redirectUri,
                scope: provider.scopes,
                state,
                code_challenge: challenge,
                code_challenge_method: 'S256',
                allow_signup: 'false',
            }).toString()

            return {
                url: url.toString(),
                state,
                verifier,
                nonce,
            }
        }

        const url = oidc.buildAuthorizationUrl(await configurationOf(provider), {
            redirect_uri: redirectUri,
            scope: provider.scopes,
            state,
            nonce,
            code_challenge: challenge,
            code_challenge_method: 'S256',
        })

        return {
            url: url.toString(),
            state,
            verifier,
            nonce,
        }
    }

    const githubJson = async (url: string, token: string): Promise<unknown> => {
        const response = await fetchImpl(url, {
            headers: {
                'accept': 'application/vnd.github+json',
                'authorization': `Bearer ${token}`,
                'user-agent': 'Strata',
            },
            signal: AbortSignal.timeout(10000),
        })

        if (! response.ok) {
            throw new SsoError(`GitHub answered ${response.status} for ${new URL(url).pathname}`)
        }

        return response.json()
    }

    const finishGithub = async (provider: SsoProvider, code: string, pending: SsoStart, redirectUri: string):
        Promise<SsoProfile> => {
        const response = await fetchImpl(`${provider.issuer}/login/oauth/access_token`, {
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                client_id: provider.clientId,
                client_secret: provider.clientSecret,
                code,
                redirect_uri: redirectUri,
                code_verifier: pending.verifier,
            }).toString(),
            signal: AbortSignal.timeout(10000),
        })
        const token = await response.json() as {
            access_token?: string
            error_description?: string
        }

        if (! response.ok || typeof token.access_token !== 'string') {
            throw new SsoError(`GitHub refused the sign-in: ${token.error_description ?? response.status}`)
        }

        const api = githubApi(provider.issuer)
        const user = await githubJson(`${api}/user`, token.access_token) as {
            id: number
            login: string
            name: string | null
        }
        const emails = await githubJson(`${api}/user/emails`, token.access_token) as Array<{
            email: string
            primary: boolean
            verified: boolean
        }>
        const primary = emails.find((item) => item.primary && item.verified)
            ?? emails.find((item) => item.verified)

        return {
            subject: String(user.id),
            email: primary?.email.toLowerCase() ?? null,
            emailVerified: primary !== undefined,
            name: user.name ?? user.login,
        }
    }

    const finish = async (provider: SsoProvider, callbackUrl: URL, pending: SsoStart, redirectUri: string):
        Promise<SsoProfile> => {
        const error = callbackUrl.searchParams.get('error')

        if (error !== null) {
            throw new SsoError(`${provider.label} did not sign you in: `
                + `${callbackUrl.searchParams.get('error_description') ?? error}`)
        }

        if (callbackUrl.searchParams.get('state') !== pending.state) {
            throw new SsoError('The sign-in does not belong to this browser; start it again')
        }

        if (provider.type === 'github') {
            return finishGithub(provider, callbackUrl.searchParams.get('code') ?? '', pending, redirectUri)
        }

        let claims: oidc.IDToken | undefined

        try {
            const tokens = await oidc.authorizationCodeGrant(await configurationOf(provider), callbackUrl, {
                pkceCodeVerifier: pending.verifier,
                expectedState: pending.state,
                expectedNonce: pending.nonce,
                idTokenExpected: true,
            })
            claims = tokens.claims()
        } catch (failure) {
            if (failure instanceof SsoError) {
                throw failure
            }

            throw new SsoError(`${provider.label} refused the sign-in: ${(failure as Error).message}`)
        }

        if (claims === undefined) {
            throw new SsoError(`${provider.label} did not send an ID token`)
        }

        const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null

        return {
            subject: claims.sub,
            email,
            emailVerified: email !== null && claims.email_verified === true,
            name: typeof claims.name === 'string' ? claims.name : null,
        }
    }

    return {
        start,
        finish,
    }
}

export type SsoClient = ReturnType<typeof createSsoClient>
