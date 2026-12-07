import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
    type AuthenticationResponseJSON,
    type AuthenticatorTransportFuture,
    type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import { AccessError } from '../access.js'
import type { Account, Accounts } from '../accounts.js'
import {
    authenticate,
    cookieName,
    createLoginLimiter,
    currentViewer,
    isAdmin,
    newToken,
    readCookie,
    roleOf,
    runAs,
    sessionCookie,
    tokenHash,
    verifyPassword,
    type Viewer,
} from '../auth.js'
import type { Config } from '../config.js'
import { InvalidRequestError, NotFoundError } from '../drivers/errors.js'
import { domainAllowed, SsoError, type SsoClient, type SsoProvider, type SsoStart } from '../sso.js'
import type { SessionLevel, Store } from '../store.js'
import { matchTotp, newTotpSecret, totpUri } from '../totp.js'

const sessionLifetimeMs = 7 * 24 * 3600 * 1000

const freshMs = 15 * 60 * 1000

const pendingMs = 5 * 60 * 1000

const ssoCookie = 'strata_sso'

const publicApi = new Set([
    '/api/health',
    '/api/session',
    '/api/login',
    '/api/login/second-factor',
    '/api/login/passkey/options',
    '/api/login/passkey',
    '/api/logout',
    '/api/setup',
])

const enrollApi = new Set(['/api/session', '/api/logout'])

type Pending<T> = T & {
    expires: number
}

const pendingMap = <T>(maxItems = 10000) => {
    const items = new Map<string, Pending<T>>()

    return {
        put: (key: string, value: T, ttl = pendingMs) => {
            for (const [itemKey, item] of items) {
                if (item.expires < Date.now() || items.size >= maxItems) {
                    items.delete(itemKey)
                }
            }

            items.set(key, {
                ...value,
                expires: Date.now() + ttl,
            })
        },
        get: (key: string): Pending<T> | null => {
            const item = items.get(key)

            if (item === undefined || item.expires < Date.now()) {
                items.delete(key)

                return null
            }

            return item
        },
        take: (key: string): Pending<T> | null => {
            const item = items.get(key)
            items.delete(key)

            return item === undefined || item.expires < Date.now() ? null : item
        },
    }
}

const unsafeInPath = (char: string): boolean => char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127

export const safeNext = (value: unknown): string => {
    const next = typeof value === 'string' ? value : '/'

    return next.startsWith('/') && ! next.startsWith('//') && ! [...next].some(unsafeInPath)
        && ! next.startsWith('/login') && ! next.startsWith('/api/')
        ? next
        : '/'
}

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

const htmlRedirect = (reply: FastifyReply, url: string) => reply
    .header('cache-control', 'no-store')
    .header('referrer-policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtml(url)}">`
        + `<title>Strata</title><a href="${escapeHtml(url)}">Continue to Strata</a>`)

const originOf = (request: FastifyRequest): string => `${request.protocol}://${request.host}`

const passkeyHost = (request: FastifyRequest): {
    origin: string
    rpId: string
} => {
    const origin = originOf(request)
    const rpId = new URL(origin).hostname

    if (/^[\d.]+$/.test(rpId) || rpId.startsWith('[')) {
        throw new InvalidRequestError(`Passkeys need a host name; open Strata at localhost instead of ${rpId}`)
    }

    return {
        origin,
        rpId,
    }
}

export const registerAuth = (app: FastifyInstance, deps: {
    config: Config
    store: Store
    accounts: Accounts
    sso: SsoClient
    settingsAvailable: boolean
    setupCode: () => string | null
    clearSetupCode: () => void
}): void => {
    const { config, store, accounts } = deps
    const idleMs = () => config.sessionHours * 3600 * 1000
    const accountLimiter = createLoginLimiter(5, 15 * 60 * 1000)
    const addressLimiter = createLoginLimiter(20, 15 * 60 * 1000)
    const nameLimiter = createLoginLimiter(30, 15 * 60 * 1000)
    const secondFactors = pendingMap<{
        user: string
    }>()
    const passkeyChallenges = pendingMap<{
        challenge: string
        user: string | null
        purpose: 'login' | 'second' | 'register'
    }>()
    const totpEnrollments = pendingMap<{
        secret: string
    }>()
    const ssoStates = pendingMap<{
        provider: string
        start: SsoStart
        redirectUri: string
        link: string | null
        next: string
    }>()
    const secure = () => config.environment === 'production'
    const setupMode = () => config.environment === 'production' && ! accounts.signInRequired()

    const viewerOf = (request: FastifyRequest): Viewer | null => {
        const token = readCookie(request.headers.cookie, cookieName)

        if (token === null) {
            return null
        }

        const hash = tokenHash(token)
        const session = store.findSession(hash)
        const user = session === null ? null : accounts.find(session.userName)
        const now = Date.now()

        if (session === null || user === null || now - Date.parse(session.lastSeenAt) > idleMs()
            || now - Date.parse(session.createdAt) > sessionLifetimeMs) {
            if (session !== null) {
                store.deleteSession(hash)
            }

            return null
        }

        if (now - Date.parse(session.lastSeenAt) > 60 * 1000) {
            store.touchSession(hash)
        }

        return {
            name: user.name,
            access: user.access,
            admin: user.admin,
            level: session.level,
            sessionHash: hash,
            signedInAt: session.createdAt,
        }
    }

    app.addHook('onRequest', (request, reply, done) => {
        const path = request.routeOptions.url ?? request.url.split('?')[0]
        const ssoPath = path.startsWith('/api/sso/')

        if (setupMode()) {
            if (path.startsWith('/api/') && ! publicApi.has(path)) {
                void reply.code(401).send({
                    error: 'Create the first administrator to continue',
                    setup: true,
                })

                return
            }

            done()

            return
        }

        if (! accounts.signInRequired()) {
            done()

            return
        }

        const viewer = viewerOf(request)
        const connection = (request.params as {
            connection?: string
        } | undefined)?.connection

        if (path.startsWith('/api/') && ! publicApi.has(path) && ! ssoPath && viewer === null) {
            void reply.code(401).send({
                error: 'Sign in to continue',
                signIn: true,
            })

            return
        }

        if (viewer?.level === 'enroll' && path.startsWith('/api/') && ! enrollApi.has(path)
            && ! path.startsWith('/api/account') && ! ssoPath) {
            void reply.code(403).send({
                error: 'Set up a second sign-in step first',
                enroll: true,
            })

            return
        }

        if (viewer !== null && connection !== undefined && roleOf(viewer, connection) === null) {
            void reply.code(404).send({
                error: `Connection ${connection} is not configured`,
            })

            return
        }

        runAs(viewer, done)
    })

    const levelAfter = (user: Account, method: 'password' | 'strong'): SessionLevel => method === 'password'
        && accounts.requireSecondFactor() && ! accounts.hasSecondFactor(user.name) ? 'enroll' : 'full'

    const startSession = (reply: FastifyReply, user: Account, level: SessionLevel) => {
        const token = newToken()
        const now = Date.now()
        store.deleteStaleSessions(new Date(now - idleMs()).toISOString(),
            new Date(now - sessionLifetimeMs).toISOString())
        store.createSession(tokenHash(token), user.name, level)
        void reply.header('set-cookie', sessionCookie(token, Math.round(sessionLifetimeMs / 1000), secure()))

        return {
            environment: config.environment,
            authRequired: true,
            user: user.name,
            level,
        }
    }

    const sessionInfo = () => {
        const viewer = currentViewer()

        return {
            environment: config.environment,
            authRequired: accounts.signInRequired(),
            setupRequired: setupMode(),
            user: viewer?.name ?? null,
            admin: deps.settingsAvailable && isAdmin(viewer),
            level: viewer?.level ?? null,
            providers: accounts.providers().filter((provider) => provider.problem === null).map((provider) => ({
                id: provider.id,
                label: provider.label,
                type: provider.type,
            })),
        }
    }

    const viewerRequired = (): Viewer => {
        const viewer = currentViewer()

        if (viewer === null) {
            throw new InvalidRequestError(accounts.signInRequired()
                ? 'Sign in to continue'
                : 'Strata has no users yet; add the first one in Settings')
        }

        return viewer
    }

    const assertFresh = (viewer: Viewer, action = 'change how you sign in') => {
        if (viewer.level !== 'enroll' && Date.now() - Date.parse(viewer.signedInAt) > freshMs) {
            throw new AccessError(`Sign in again to ${action}; it was more than 15 minutes ago`)
        }
    }

    const assertAdmin = () => {
        if (! isAdmin(currentViewer())) {
            throw new AccessError('Only an administrator may manage users')
        }
    }

    const assertFreshAdmin = () => {
        assertAdmin()
        const viewer = currentViewer()

        if (viewer !== null) {
            assertFresh(viewer, 'manage users and sign-in')
        }
    }

    const blocked = (request: FastifyRequest, keys: string[]) => accountLimiter.blocked(keys)
        || addressLimiter.blocked([request.ip])

    const failed = (request: FastifyRequest, keys: string[]) => {
        accountLimiter.failed(keys)
        addressLimiter.failed([request.ip])
    }

    const tooMany = (reply: FastifyReply) => reply.code(429).send({
        error: 'Too many failed attempts; try again in 15 minutes',
    })

    app.get('/api/session', async () => sessionInfo())

    app.post<{
        Body: {
            name?: string
            password?: string
        }
    }>('/api/login', async (request, reply) => {
        if (! accounts.signInRequired()) {
            throw new InvalidRequestError('Signing in is not enabled; there are no users yet')
        }

        const name = String(request.body?.name ?? '').trim()
        const keys = [`${request.ip}/${name.toLowerCase()}`]

        if (blocked(request, keys) || nameLimiter.blocked([name.toLowerCase()])) {
            return tooMany(reply)
        }

        const user = authenticate(accounts.list(), name, String(request.body?.password ?? ''))

        if (user === null) {
            failed(request, keys)
            nameLimiter.failed([name.toLowerCase()])

            return reply.code(401).send({
                error: 'Wrong name or password',
            })
        }

        accountLimiter.reset(keys[0])

        if (accounts.hasSecondFactor(user.name)) {
            const token = newToken()
            secondFactors.put(token, {
                user: user.name,
            })

            return {
                secondFactor: {
                    token,
                    totp: accounts.hasTotp(user.name),
                    passkey: store.listPasskeys(user.name).length > 0,
                },
            }
        }

        return startSession(reply, user, levelAfter(user, 'password'))
    })

    app.post<{
        Body: {
            token?: string
            code?: string
        }
    }>('/api/login/second-factor', async (request, reply) => {
        const pending = secondFactors.get(String(request.body?.token ?? ''))

        if (pending === null) {
            throw new InvalidRequestError('The sign-in took too long; enter your password again')
        }

        const keys = [`second/${pending.user}`]

        if (blocked(request, keys)) {
            return tooMany(reply)
        }

        const user = accounts.find(pending.user)
        const method = user === null ? null : accounts.checkCode(pending.user, String(request.body?.code ?? ''))

        if (user === null || method === null) {
            failed(request, keys)

            return reply.code(401).send({
                error: 'Wrong code',
            })
        }

        accountLimiter.reset(keys[0])
        secondFactors.take(String(request.body?.token))

        return {
            ...startSession(reply, user, 'full'),
            recoveryLeft: method === 'recovery' ? accounts.recoveryLeft(user.name) : null,
        }
    })

    app.post<{
        Body: {
            token?: string
        }
    }>('/api/login/passkey/options', async (request) => {
        const { rpId } = passkeyHost(request)
        const token = request.body?.token
        const pending = typeof token === 'string' ? secondFactors.get(token) : null

        if (typeof token === 'string' && pending === null) {
            throw new InvalidRequestError('The sign-in took too long; enter your password again')
        }

        const options = await generateAuthenticationOptions({
            rpID: rpId,
            userVerification: pending === null ? 'required' : 'preferred',
            allowCredentials: pending === null ? [] : store.listPasskeys(pending.user)
                .filter((passkey) => passkey.rpId === rpId)
                .map((passkey) => ({
                    id: passkey.id,
                    transports: passkey.transports as AuthenticatorTransportFuture[],
                })),
        })
        const challengeId = newToken()
        passkeyChallenges.put(challengeId, {
            challenge: options.challenge,
            user: pending?.user ?? null,
            purpose: pending === null ? 'login' : 'second',
        })

        return {
            challengeId,
            options,
        }
    })

    app.post<{
        Body: {
            challengeId?: string
            token?: string
            response?: AuthenticationResponseJSON
        }
    }>('/api/login/passkey', async (request, reply) => {
        const { origin, rpId } = passkeyHost(request)
        const challenge = passkeyChallenges.take(String(request.body?.challengeId ?? ''))
        const response = request.body?.response

        if (challenge === null || challenge.purpose === 'register' || response === undefined) {
            throw new InvalidRequestError('The passkey request took too long; try again')
        }

        if (blocked(request, [`passkey/${request.ip}`])) {
            return tooMany(reply)
        }

        const passkey = store.findPasskey(String(response.id))
        const user = passkey === null ? null : accounts.find(passkey.userName)
        const refuse = () => {
            failed(request, [`passkey/${request.ip}`])

            return reply.code(401).send({
                error: 'This passkey is not known to Strata',
            })
        }

        if (passkey === null || user === null || passkey.rpId !== rpId
            || (challenge.user !== null && challenge.user !== passkey.userName)) {
            return refuse()
        }

        let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>

        try {
            verification = await verifyAuthenticationResponse({
                response,
                expectedChallenge: challenge.challenge,
                expectedOrigin: origin,
                expectedRPID: rpId,
                requireUserVerification: challenge.purpose === 'login',
                credential: {
                    id: passkey.id,
                    publicKey: isoBase64URL.toBuffer(passkey.publicKey),
                    counter: passkey.counter,
                    transports: passkey.transports as AuthenticatorTransportFuture[],
                },
            })
        } catch {
            return refuse()
        }

        if (! verification.verified) {
            return refuse()
        }

        store.usePasskey(passkey.id, verification.authenticationInfo.newCounter)

        if (challenge.purpose === 'second') {
            secondFactors.take(String(request.body?.token ?? ''))
        }

        return startSession(reply, user, 'full')
    })

    app.post('/api/logout', async (request, reply) => {
        const token = readCookie(request.headers.cookie, cookieName)

        if (token !== null) {
            store.deleteSession(tokenHash(token))
        }

        void reply.header('set-cookie', sessionCookie('', 0, secure()))

        return {
            ok: true,
        }
    })

    app.post<{
        Body: {
            code?: string
            name?: string
            password?: string
        }
    }>('/api/setup', async (request, reply) => {
        const code = deps.setupCode()

        if (! setupMode() || code === null) {
            throw new InvalidRequestError('Strata already has users')
        }

        if (addressLimiter.blocked([request.ip])) {
            return tooMany(reply)
        }

        if (String(request.body?.code ?? '').trim().toUpperCase() !== code) {
            addressLimiter.failed([request.ip])

            return reply.code(401).send({
                error: 'Wrong setup code; it is printed in the log of the Strata container',
            })
        }

        const user = accounts.createUser({
            name: request.body?.name,
            password: String(request.body?.password ?? ''),
            admin: true,
            access: {
                '*': 'write',
            },
        })

        deps.clearSetupCode()

        return startSession(reply, user, levelAfter(user, 'password'))
    })

    app.get('/api/account', async (request) => {
        const viewer = viewerRequired()
        const user = accounts.find(viewer.name) as Account
        const linked = store.listIdentities(viewer.name)

        return {
            name: user.name,
            email: user.email,
            origin: user.origin,
            admin: user.admin,
            hasPassword: user.passwordHash !== null,
            level: viewer.level,
            fresh: viewer.level === 'enroll' || Date.now() - Date.parse(viewer.signedInAt) <= freshMs,
            requireSecondFactor: accounts.requireSecondFactor(),
            totp: accounts.hasTotp(viewer.name),
            recoveryLeft: accounts.recoveryLeft(viewer.name),
            passkeys: store.listPasskeys(viewer.name).map((passkey) => ({
                id: passkey.id,
                label: passkey.label,
                createdAt: passkey.createdAt,
                lastUsedAt: passkey.lastUsedAt,
                here: passkey.rpId === new URL(originOf(request)).hostname,
            })),
            identities: linked.map((identity) => ({
                provider: identity.provider,
                label: accounts.provider(identity.provider)?.label ?? identity.provider,
                subject: identity.subject,
                email: identity.email,
                createdAt: identity.createdAt,
            })),
            providers: accounts.providers().filter((provider) => provider.problem === null).map((provider) => ({
                id: provider.id,
                label: provider.label,
                type: provider.type,
            })),
        }
    })

    app.post<{
        Body: {
            current?: string
            password?: string
        }
    }>('/api/account/password', async (request, reply) => {
        const viewer = viewerRequired()
        const user = accounts.find(viewer.name) as Account
        const keys = [`password/${viewer.name}`]

        if (blocked(request, keys)) {
            return tooMany(reply)
        }

        if (user.passwordHash !== null && ! verifyPassword(String(request.body?.current ?? ''), user.passwordHash)) {
            failed(request, keys)

            return reply.code(401).send({
                error: 'The current password is wrong',
            })
        }

        if (user.passwordHash === null) {
            assertFresh(viewer)
        }

        accounts.changePassword(viewer.name, String(request.body?.password ?? ''), viewer.sessionHash)

        return {
            ok: true,
        }
    })

    app.post('/api/account/totp/start', async () => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        const secret = newTotpSecret()
        const uri = totpUri(secret, viewer.name, config.environment === 'production' ? 'Strata' : 'Strata (local)')
        totpEnrollments.put(viewer.name, {
            secret,
        }, 10 * 60 * 1000)

        return {
            secret,
            uri,
            qr: await QRCode.toDataURL(uri, {
                margin: 1,
                width: 220,
            }),
        }
    })

    app.post<{
        Body: {
            code?: string
        }
    }>('/api/account/totp/confirm', async (request) => {
        const viewer = viewerRequired()
        const pending = totpEnrollments.get(viewer.name)

        if (pending === null) {
            throw new InvalidRequestError('Start the setup again; it took longer than 10 minutes')
        }

        const step = matchTotp(pending.secret, String(request.body?.code ?? ''), null)

        if (step === null) {
            throw new InvalidRequestError('The code does not match; check the time on your phone and try again')
        }

        totpEnrollments.take(viewer.name)
        const recoveryCodes = accounts.enableTotp(viewer.name, pending.secret, step)
        store.setSessionLevel(viewer.sessionHash, 'full')

        return {
            recoveryCodes,
        }
    })

    const assertCanDropFactor = (remaining: number) => {
        if (remaining === 0 && accounts.requireSecondFactor()) {
            throw new InvalidRequestError('A second sign-in step is required; add a passkey or an authenticator app '
                + 'before you remove the last one')
        }
    }

    app.post<{
        Body: {
            code?: string
        }
    }>('/api/account/totp/disable', async (request, reply) => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        assertCanDropFactor(store.listPasskeys(viewer.name).length)
        const keys = [`second/${viewer.name}`]

        if (blocked(request, keys)) {
            return tooMany(reply)
        }

        if (accounts.checkCode(viewer.name, String(request.body?.code ?? '')) === null) {
            failed(request, keys)

            return reply.code(401).send({
                error: 'Wrong code',
            })
        }

        accounts.disableTotp(viewer.name)

        return {
            ok: true,
        }
    })

    app.post<{
        Body: {
            code?: string
        }
    }>('/api/account/recovery', async (request, reply) => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        const keys = [`second/${viewer.name}`]

        if (! accounts.hasTotp(viewer.name)) {
            throw new InvalidRequestError('Recovery codes come with an authenticator app; set one up first')
        }

        if (blocked(request, keys)) {
            return tooMany(reply)
        }

        if (accounts.checkCode(viewer.name, String(request.body?.code ?? '')) === null) {
            failed(request, keys)

            return reply.code(401).send({
                error: 'Wrong code',
            })
        }

        return {
            recoveryCodes: accounts.newRecoveryCodes(viewer.name),
        }
    })

    app.post('/api/account/passkeys/options', async (request) => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        const { rpId } = passkeyHost(request)
        const options = await generateRegistrationOptions({
            rpName: 'Strata',
            rpID: rpId,
            userName: viewer.name,
            userID: isoBase64URL.toBuffer(accounts.webauthnId(viewer.name)),
            attestationType: 'none',
            excludeCredentials: store.listPasskeys(viewer.name).filter((passkey) => passkey.rpId === rpId)
                .map((passkey) => ({
                    id: passkey.id,
                    transports: passkey.transports as AuthenticatorTransportFuture[],
                })),
            authenticatorSelection: {
                residentKey: 'required',
                userVerification: 'preferred',
            },
        })
        const challengeId = newToken()
        passkeyChallenges.put(challengeId, {
            challenge: options.challenge,
            user: viewer.name,
            purpose: 'register',
        })

        return {
            challengeId,
            options,
        }
    })

    app.post<{
        Body: {
            challengeId?: string
            label?: string
            response?: RegistrationResponseJSON
        }
    }>('/api/account/passkeys', async (request) => {
        const viewer = viewerRequired()
        const { origin, rpId } = passkeyHost(request)
        const challenge = passkeyChallenges.take(String(request.body?.challengeId ?? ''))
        const response = request.body?.response

        if (challenge === null || challenge.purpose !== 'register' || challenge.user !== viewer.name
            || response === undefined) {
            throw new InvalidRequestError('The passkey request took too long; try again')
        }

        let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>

        try {
            verification = await verifyRegistrationResponse({
                response,
                expectedChallenge: challenge.challenge,
                expectedOrigin: origin,
                expectedRPID: rpId,
                requireUserVerification: false,
            })
        } catch (error) {
            throw new InvalidRequestError(`The passkey was not accepted: ${(error as Error).message}`)
        }

        if (! verification.verified || verification.registrationInfo === undefined) {
            throw new InvalidRequestError('The passkey was not accepted')
        }

        const { credential } = verification.registrationInfo

        if (store.findPasskey(credential.id) !== null) {
            throw new InvalidRequestError('This passkey is already registered')
        }

        const label = String(request.body?.label ?? '').trim().slice(0, 60)
        store.addPasskey({
            id: credential.id,
            userName: viewer.name,
            rpId,
            publicKey: isoBase64URL.fromBuffer(credential.publicKey),
            counter: credential.counter,
            transports: credential.transports ?? [],
            label: label === '' ? 'Passkey' : label,
        })
        store.setSessionLevel(viewer.sessionHash, 'full')

        return {
            ok: true,
        }
    })

    app.delete<{
        Params: {
            id: string
        }
    }>('/api/account/passkeys/:id', async (request) => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        assertCanDropFactor(store.listPasskeys(viewer.name).length - 1 + (accounts.hasTotp(viewer.name) ? 1 : 0))

        if (! store.deletePasskey(viewer.name, request.params.id)) {
            throw new NotFoundError('The passkey does not exist')
        }

        return {
            ok: true,
        }
    })

    app.delete<{
        Params: {
            provider: string
            subject: string
        }
    }>('/api/account/identities/:provider/:subject', async (request) => {
        const viewer = viewerRequired()
        assertFresh(viewer)
        const user = accounts.find(viewer.name) as Account

        if (user.passwordHash === null && store.listIdentities(viewer.name).length === 1
            && store.listPasskeys(viewer.name).length === 0) {
            throw new InvalidRequestError('This is your only way to sign in; set a password or add a passkey first')
        }

        if (! store.deleteIdentity(viewer.name, request.params.provider, request.params.subject)) {
            throw new NotFoundError('The sign-in is not connected')
        }

        return {
            ok: true,
        }
    })

    app.post('/api/account/sessions/end-others', async () => {
        const viewer = viewerRequired()
        store.deleteUserSessions(viewer.name, viewer.sessionHash)

        return {
            ok: true,
        }
    })

    const userView = (user: Account) => ({
        name: user.name,
        email: user.email,
        admin: user.admin,
        access: user.access,
        origin: user.origin,
        hasPassword: user.passwordHash !== null,
        totp: accounts.hasTotp(user.name),
        passkeys: store.listPasskeys(user.name).length,
        identities: store.listIdentities(user.name).map((identity) => ({
            provider: identity.provider,
            email: identity.email,
        })),
    })

    const providerView = (provider: SsoProvider, request: FastifyRequest) => ({
        id: provider.id,
        label: provider.label,
        type: provider.type,
        issuer: provider.issuer,
        clientId: provider.clientId,
        secretSet: provider.clientSecret !== '' || accounts.storedProviders()
            .some((item) => item.id === provider.id && item.clientSecret !== null),
        scopes: provider.scopes,
        allowedDomains: provider.allowedDomains,
        createUsers: provider.createUsers,
        newUserAccess: provider.newUserAccess,
        origin: provider.origin,
        problem: provider.problem,
        callbackUrl: `${originOf(request)}/api/sso/${provider.id}/callback`,
    })

    const usersView = (request: FastifyRequest) => ({
        users: accounts.list().map(userView),
        requireSecondFactor: accounts.requireSecondFactor(),
        requireSecondFactorFixed: accounts.requireSecondFactorFixed(),
        providers: accounts.providers().map((provider) => providerView(provider, request)),
        callbackBase: `${originOf(request)}/api/sso/`,
        me: currentViewer()?.name ?? null,
    })

    app.get('/api/settings/users', async (request) => {
        assertAdmin()

        return usersView(request)
    })

    app.post<{
        Body: Record<string, unknown>
    }>('/api/settings/users', async (request, reply) => {
        assertFreshAdmin()
        const first = ! accounts.signInRequired()

        if (first && request.body?.admin !== true) {
            throw new InvalidRequestError('The first user must be an administrator')
        }

        const user = accounts.createUser(request.body ?? {})

        if (first) {
            if (user.passwordHash === null) {
                accounts.deleteUser(user.name)

                throw new InvalidRequestError('The first administrator needs a password')
            }

            startSession(reply, user, levelAfter(user, 'password'))
        }

        return usersView(request)
    })

    app.put<{
        Params: {
            name: string
        }
        Body: Record<string, unknown>
    }>('/api/settings/users/:name', async (request) => {
        assertFreshAdmin()
        accounts.updateUser(request.params.name, request.body ?? {})

        return usersView(request)
    })

    app.delete<{
        Params: {
            name: string
        }
    }>('/api/settings/users/:name', async (request) => {
        assertFreshAdmin()

        if (request.params.name === currentViewer()?.name) {
            throw new InvalidRequestError('You cannot delete yourself')
        }

        accounts.deleteUser(request.params.name)

        return usersView(request)
    })

    app.post<{
        Params: {
            name: string
        }
    }>('/api/settings/users/:name/reset-second-factor', async (request) => {
        assertFreshAdmin()

        if (accounts.find(request.params.name) === null) {
            throw new NotFoundError(`User ${request.params.name} does not exist`)
        }

        accounts.resetSecondFactor(request.params.name)

        return usersView(request)
    })

    app.put<{
        Body: {
            requireSecondFactor?: boolean
        }
    }>('/api/settings/security', async (request) => {
        assertFreshAdmin()
        accounts.setRequireSecondFactor(request.body?.requireSecondFactor === true)

        if (accounts.requireSecondFactor()) {
            for (const user of accounts.list().filter((item) => ! accounts.hasSecondFactor(item.name))) {
                store.deleteUserSessions(user.name, currentViewer()?.sessionHash ?? null)
            }
        }

        return usersView(request)
    })

    app.post<{
        Body: unknown
    }>('/api/settings/sso', async (request) => {
        assertFreshAdmin()
        accounts.createProvider(request.body)

        return usersView(request)
    })

    app.put<{
        Params: {
            id: string
        }
        Body: unknown
    }>('/api/settings/sso/:id', async (request) => {
        assertFreshAdmin()
        accounts.updateProvider(request.params.id, request.body)

        return usersView(request)
    })

    app.delete<{
        Params: {
            id: string
        }
    }>('/api/settings/sso/:id', async (request) => {
        assertFreshAdmin()
        accounts.deleteProvider(request.params.id)

        return usersView(request)
    })

    const ssoFailure = (reply: FastifyReply, link: boolean, message: string) => htmlRedirect(reply,
        `${link ? '/account' : '/login'}?error=${encodeURIComponent(message)}`)

    app.get<{
        Params: {
            id: string
        }
        Querystring: {
            next?: string
            link?: string
        }
    }>('/api/sso/:id/start', async (request, reply) => {
        const provider = accounts.provider(request.params.id)
        const link = request.query.link === '1'
        const viewer = link ? viewerOf(request) : null

        if (provider === null) {
            return ssoFailure(reply, link, `Sign-in provider ${request.params.id} does not exist`)
        }

        if (setupMode() || (! accounts.signInRequired() && ! link)) {
            return ssoFailure(reply, link, 'Add a user first; there is nobody to sign in as')
        }

        if (link && (viewer === null || Date.now() - Date.parse(viewer.signedInAt) > freshMs)) {
            return ssoFailure(reply, true, 'Sign in again to connect another sign-in; it was more than 15 minutes ago')
        }

        const redirectUri = `${originOf(request)}/api/sso/${provider.id}/callback`

        try {
            const start = await deps.sso.start(provider, redirectUri)
            ssoStates.put(start.state, {
                provider: provider.id,
                start,
                redirectUri,
                link: viewer?.name ?? null,
                next: safeNext(request.query.next),
            }, 10 * 60 * 1000)

            return reply
                .header('set-cookie', [
                    `${ssoCookie}=${start.state}`,
                    'Path=/api/sso',
                    'HttpOnly',
                    'SameSite=Lax',
                    'Max-Age=600',
                    ...secure() ? ['Secure'] : [],
                ].join('; '))
                .header('cache-control', 'no-store')
                .redirect(start.url)
        } catch (error) {
            return ssoFailure(reply, link, (error as Error).message)
        }
    })

    const signInWith = (provider: SsoProvider, subject: string, email: string | null, emailVerified: boolean):
        Account => {
        const identity = store.findIdentity(provider.id, subject)

        if (identity !== null) {
            const user = accounts.find(identity.userName)

            if (user !== null) {
                return user
            }

            store.deleteIdentity(identity.userName, provider.id, subject)
        }

        if (email === null || ! emailVerified) {
            throw new SsoError(`${provider.label} did not confirm your e-mail address, so Strata cannot find your `
                + 'user; ask an administrator to connect it')
        }

        const user = accounts.findByEmail(email) ?? (provider.createUsers
            ? accounts.createFromProvider(provider, email)
            : null)

        if (user === null) {
            throw new SsoError(`Strata has no user with the e-mail ${email}; ask an administrator to add you`)
        }

        if (user.admin || accounts.hasSecondFactor(user.name)) {
            throw new SsoError(`Sign in to Strata first and connect ${provider.label} on your account page; `
                + 'administrators and users with a second sign-in step are not connected by e-mail')
        }

        store.addIdentity({
            provider: provider.id,
            subject,
            userName: user.name,
            email,
        })

        return user
    }

    app.get<{
        Params: {
            id: string
        }
        Querystring: {
            state?: string
        }
    }>('/api/sso/:id/callback', async (request, reply) => {
        const state = String(request.query.state ?? '')
        const pending = ssoStates.take(state)
        void reply.header('set-cookie', `${ssoCookie}=; Path=/api/sso; HttpOnly; SameSite=Lax; Max-Age=0`)

        if (pending === null || pending.provider !== request.params.id
            || readCookie(request.headers.cookie, ssoCookie) !== state) {
            return ssoFailure(reply, false, 'The sign-in expired or was started in another browser; try again')
        }

        const provider = accounts.provider(pending.provider)
        const link = pending.link !== null

        if (provider === null) {
            return ssoFailure(reply, link, 'The sign-in provider was removed')
        }

        try {
            const profile = await deps.sso.finish(provider, new URL(`${originOf(request)}${request.url}`),
                pending.start, pending.redirectUri)

            if (! domainAllowed(provider, profile.email)) {
                throw new SsoError(`${provider.label} accounts from ${profile.email?.split('@').at(-1) ?? 'unknown'} `
                    + `may not sign in to Strata; allowed: ${provider.allowedDomains.join(', ')}`)
            }

            if (pending.link !== null) {
                const existing = store.findIdentity(provider.id, profile.subject)

                if (existing !== null && existing.userName !== pending.link) {
                    throw new SsoError(`This ${provider.label} account is already connected to another user`)
                }

                if (existing === null) {
                    store.addIdentity({
                        provider: provider.id,
                        subject: profile.subject,
                        userName: pending.link,
                        email: profile.email,
                    })
                }

                return htmlRedirect(reply, `/account?linked=${encodeURIComponent(provider.label)}`)
            }

            const user = signInWith(provider, profile.subject, profile.email, profile.emailVerified)
            const token = newToken()
            store.createSession(tokenHash(token), user.name, 'full')
            void reply.header('set-cookie', sessionCookie(token, Math.round(sessionLifetimeMs / 1000), secure()))

            return htmlRedirect(reply, pending.next)
        } catch (error) {
            return ssoFailure(reply, link, (error as Error).message)
        }
    })
}

export const newSetupCode = (): string => {
    const code = randomBytes(5).toString('hex').toUpperCase()

    return `${code.slice(0, 5)}-${code.slice(5)}`
}
