import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '../../src/auth.js'
import type { Config } from '../../src/config.js'
import { signIn as cliSignIn } from '../../src/cli.js'
import { createApp } from '../../src/http/app.js'
import { createSsoClient } from '../../src/sso.js'
import { createStore } from '../../src/store.js'
import { totpCode } from '../../src/totp.js'
import { softAuthenticator } from '../softAuthenticator.js'
import { headers, testConfig } from './helpers.js'

const password = 'integration password'
const dataDirs: string[] = []
const closers: Array<() => Promise<void>> = []

const idp = 'http://localhost:9911'
const ghe = 'http://localhost:9912'
const rsa = generateKeyPairSync('rsa', {
    modulusLength: 2048,
})
const codes = new Map<string, {
    nonce: string | null
    challenge: string
    clientId: string
    email: string
    verified: boolean
    subject: string
}>()
const idpUser = {
    email: 'ana@example.test',
    verified: true,
    subject: 'idp-ana',
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: {
        'content-type': 'application/json',
    },
})

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url')

const idToken = (claims: Record<string, unknown>) => {
    const head = b64url(JSON.stringify({
        alg: 'RS256',
        kid: 'it',
        typ: 'JWT',
    }))
    const body = b64url(JSON.stringify(claims))
    const signature = createSign('RSA-SHA256').update(`${head}.${body}`).sign(rsa.privateKey)

    return `${head}.${body}.${b64url(signature)}`
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body
        : init?.body instanceof URLSearchParams ? init.body.toString() : '')

    if (url.origin === idp && url.pathname === '/.well-known/openid-configuration') {
        return json({
            issuer: idp,
            authorization_endpoint: `${idp}/authorize`,
            token_endpoint: `${idp}/token`,
            jwks_uri: `${idp}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
            code_challenge_methods_supported: ['S256'],
        })
    }

    if (url.origin === idp && url.pathname === '/jwks') {
        return json({
            keys: [
                {
                    ...rsa.publicKey.export({
                        format: 'jwk',
                    }),
                    kid: 'it',
                    alg: 'RS256',
                    use: 'sig',
                },
            ],
        })
    }

    const tokenUrl = url.origin === idp && url.pathname === '/token'
    const githubToken = url.origin === ghe && url.pathname === '/login/oauth/access_token'

    if (tokenUrl || githubToken) {
        const grant = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '')
        const basic = String(new Headers(init?.headers).get('authorization') ?? '')
        const clientId = form.get('client_id') ?? decodeURIComponent(Buffer.from(basic.replace(/^Basic /, ''),
            'base64').toString().split(':')[0])

        if (grant === undefined || s256(form.get('code_verifier') ?? '') !== grant.challenge
            || clientId !== grant.clientId) {
            return json({
                error: 'invalid_grant',
                error_description: 'bad code or verifier',
            }, 400)
        }

        if (githubToken) {
            return json({
                access_token: `gh-${grant.subject}`,
                token_type: 'bearer',
            })
        }

        const now = Math.floor(Date.now() / 1000)

        return json({
            access_token: 'idp-access',
            token_type: 'Bearer',
            expires_in: 300,
            id_token: idToken({
                iss: idp,
                aud: grant.clientId,
                sub: grant.subject,
                iat: now,
                exp: now + 300,
                nonce: grant.nonce,
                email: grant.email,
                email_verified: grant.verified,
                name: 'Ana',
            }),
        })
    }

    if (url.origin === ghe && url.pathname.startsWith('/api/v3/')) {
        const token = String(new Headers(init?.headers).get('authorization')).replace('Bearer gh-', '')

        if (url.pathname === '/api/v3/user') {
            return json({
                id: Number(token),
                login: 'octo',
                name: null,
            })
        }

        return json([
            {
                email: 'other@elsewhere.test',
                primary: false,
                verified: true,
            },
            {
                email: 'Octo@Example.test',
                primary: true,
                verified: true,
            },
        ])
    }

    return json({
        error: `unexpected ${url}`,
    }, 500)
}

const authorizeAt = (location: string, user = idpUser) => {
    const url = new URL(location)
    const code = randomBytes(8).toString('hex')
    codes.set(code, {
        nonce: url.searchParams.get('nonce'),
        challenge: String(url.searchParams.get('code_challenge')),
        clientId: String(url.searchParams.get('client_id')),
        ...user,
    })

    return `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}`
}

const setup = (overrides: Partial<Config> = {}) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'strata-it-accounts-'))
    dataDirs.push(dataDir)
    const store = createStore(':memory:')
    const created = createApp({
        config: {
            ...testConfig(),
            dataDir,
            ...overrides,
        },
        store,
        uiDir: null,
        ssoClient: createSsoClient(fakeFetch),
        announce: false,
    })
    closers.push(async () => {
        await created.close()
        store.close()
    })

    const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string | null = null,
        payload?: object) => created.app.inject({
        method,
        url,
        headers: {
            ...headers,
            ...cookie === null ? {} : {
                cookie,
            },
        },
        payload,
    })

    const cookieOf = (response: Awaited<ReturnType<typeof request>>) => {
        const header = response.headers['set-cookie']
        const list = Array.isArray(header) ? header : [String(header ?? '')]

        return list.find((item) => item.startsWith('strata_session='))?.split(';')[0] ?? ''
    }

    const signIn = async (name: string, secret = password) => {
        const response = await request('POST', '/api/login', null, {
            name,
            password: secret,
        })

        return {
            response,
            cookie: cookieOf(response),
        }
    }

    return {
        ...created,
        store,
        request,
        cookieOf,
        signIn,
    }
}

afterEach(() => {
    vi.useRealTimers()
})

afterAll(async () => {
    for (const close of closers) {
        await close()
    }

    for (const dir of dataDirs) {
        rmSync(dir, {
            recursive: true,
            force: true,
        })
    }
})

describe('users managed in Strata', () => {
    it('starts open, then makes the first administrator sign in', async () => {
        const { request, cookieOf } = setup()

        expect((await request('GET', '/api/session')).json()).toMatchObject({
            authRequired: false,
            user: null,
        })
        expect((await request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            access: {
                '*': 'write',
            },
        })).json().error).toContain('must be an administrator')

        const created = await request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
            access: {
                '*': 'write',
            },
        })
        const cookie = cookieOf(created)

        expect(created.statusCode, created.body).toBe(200)
        expect(created.json().users).toEqual([
            expect.objectContaining({
                name: 'ana',
                admin: true,
                origin: 'app',
                hasPassword: true,
            }),
        ])
        expect((await request('GET', '/api/connections')).statusCode).toBe(401)
        expect((await request('GET', '/api/session', cookie)).json()).toMatchObject({
            user: 'ana',
            authRequired: true,
            level: 'full',
        })
    })

    it('lets an administrator add, change and delete users but keeps the last administrator', async () => {
        const { request, signIn } = setup()
        await request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
        })
        const { cookie } = await signIn('ana')
        const added = await request('POST', '/api/settings/users', cookie, {
            name: 'bob',
            password,
            email: 'Bob@Example.test',
            access: {
                lite: 'read',
            },
        })

        expect(added.statusCode, added.body).toBe(200)
        expect((await request('POST', '/api/settings/users', cookie, {
            name: 'bob',
            password,
        })).json().error).toContain('already')
        expect((await request('POST', '/api/settings/users', cookie, {
            name: 'short',
            password: 'short',
        })).statusCode).toBe(400)

        const bob = await signIn('bob')
        const bobCookie = bob.cookie

        expect(bob.response.statusCode).toBe(200)
        expect((await request('GET', '/api/settings/users', bobCookie)).statusCode).toBe(403)
        expect((await request('GET', '/api/c/pg/databases', bobCookie)).statusCode).toBe(404)
        expect((await request('PUT', '/api/settings/users/ana', cookie, {
            admin: false,
        })).json().error).toContain('administrator')
        expect((await request('DELETE', '/api/settings/users/ana', cookie)).json().error).toContain('yourself')

        const changed = await request('PUT', '/api/settings/users/bob', cookie, {
            password: 'a brand new password',
        })

        expect(changed.statusCode, changed.body).toBe(200)
        expect((await request('GET', '/api/session', bobCookie)).json().user).toBeNull()
        expect((await signIn('bob', 'a brand new password')).response.statusCode).toBe(200)
        expect((await request('DELETE', '/api/settings/users/bob', cookie)).json().users).toHaveLength(1)
        expect((await signIn('bob', 'a brand new password')).response.statusCode).toBe(401)
    })

    it('shows users from the connections file but does not let anyone change them', async () => {
        const { request, signIn } = setup({
            users: [
                {
                    name: 'root',
                    passwordHash: hashPassword(password),
                    admin: true,
                    email: null,
                    access: {
                        '*': 'write',
                    },
                },
            ],
        })
        const { cookie } = await signIn('root')
        const users = (await request('GET', '/api/settings/users', cookie)).json().users

        expect(users).toEqual([
            expect.objectContaining({
                name: 'root',
                origin: 'file',
            }),
        ])
        expect((await request('PUT', '/api/settings/users/root', cookie, {
            admin: false,
        })).json().error).toContain('connections file')
        expect((await request('POST', '/api/account/password', cookie, {
            current: password,
            password: 'another long password',
        })).json().error).toContain('connections file')
    })
})

describe('the first administrator in production', () => {
    it('needs the setup code from the log', async () => {
        const { request, setupCode } = setup({
            environment: 'production',
        })
        const code = setupCode()

        expect(code).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/)
        expect((await request('GET', '/api/session')).json()).toMatchObject({
            setupRequired: true,
        })
        expect((await request('GET', '/api/connections')).json()).toMatchObject({
            setup: true,
        })
        expect((await request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
        })).statusCode).toBe(401)
        expect((await request('POST', '/%61pi/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
        })).statusCode).toBe(401)
        expect(setupCode()).toBe(code)
        expect((await request('POST', '/api/setup', null, {
            code: 'AAAAA-AAAAA',
            name: 'ana',
            password,
        })).statusCode).toBe(401)

        const created = await request('POST', '/api/setup', null, {
            code: String(code).toLowerCase(),
            name: 'ana',
            password,
        })

        expect(created.statusCode, created.body).toBe(200)
        expect(String(created.headers['set-cookie'])).toContain('Secure')
        expect(setupCode()).toBeNull()
        expect((await request('POST', '/api/setup', null, {
            code,
            name: 'eve',
            password,
        })).statusCode).toBe(400)
    })
})

describe('guessing passwords in production', () => {
    const wrongPasswords = async (remoteAddress: string, forwardedFor: (index: number) => string, count = 6) => {
        const { app } = setup({
            environment: 'production',
            users: [
                {
                    name: 'ana',
                    passwordHash: hashPassword(password),
                    admin: true,
                    email: null,
                    access: {
                        '*': 'write',
                    },
                },
            ],
        })
        const statuses = []

        for (let index = 0; index < count; index++) {
            statuses.push((await app.inject({
                method: 'POST',
                url: '/api/login',
                remoteAddress,
                headers: {
                    ...headers,
                    'x-forwarded-for': forwardedFor(index),
                },
                payload: {
                    name: 'ana',
                    password: 'wrong password',
                },
            })).statusCode)
        }

        return statuses
    }

    it('ignores X-Forwarded-For from a client that is not a proxy', async () => {
        expect(await wrongPasswords('203.0.113.7', (index) => `198.51.100.${index}`))
            .toEqual([401, 401, 401, 401, 401, 429])
    })

    it('counts each client behind a proxy on a private address', async () => {
        expect(await wrongPasswords('172.18.0.2', (index) => `198.51.100.${index}`))
            .toEqual([401, 401, 401, 401, 401, 401])
        expect(await wrongPasswords('172.18.0.2', () => '198.51.100.1'))
            .toEqual([401, 401, 401, 401, 401, 429])
    })

    it('slows down guessing one name from many addresses', async () => {
        const statuses = await wrongPasswords('172.18.0.2', (index) => `198.51.100.${index}`, 32)

        expect(statuses.slice(0, 30)).toEqual(Array.from({
            length: 30,
        }, () => 401))
        expect(statuses.slice(30)).toEqual([429, 429])
    })
})

describe('a second sign-in step', () => {
    const withUser = async (overrides: Partial<Config> = {}) => {
        const context = setup(overrides)
        await context.request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
        })

        return {
            ...context,
            cookie: (await context.signIn('ana')).cookie,
        }
    }

    const enableTotp = async (context: Awaited<ReturnType<typeof withUser>>) => {
        const started = (await context.request('POST', '/api/account/totp/start', context.cookie)).json()
        const confirmed = await context.request('POST', '/api/account/totp/confirm', context.cookie, {
            code: totpCode(started.secret, Math.floor(Date.now() / 30000)),
        })

        return {
            secret: started.secret as string,
            uri: started.uri as string,
            qr: started.qr as string,
            recoveryCodes: confirmed.json().recoveryCodes as string[],
        }
    }

    it('signs in with an authenticator app code once, or with a recovery code', async () => {
        vi.useFakeTimers({
            toFake: ['Date'],
        })
        vi.setSystemTime(new Date('2026-12-07T10:00:05Z'))
        const context = await withUser()
        const { request, signIn } = context
        const totp = await enableTotp(context)

        expect(totp.uri).toContain('otpauth://totp/')
        expect(totp.qr).toMatch(/^data:image\/png;base64,/)
        expect(totp.recoveryCodes).toHaveLength(10)

        const sameWindow = await signIn('ana')

        expect((await request('POST', '/api/login/second-factor', null, {
            token: sameWindow.response.json().secondFactor.token,
            code: totpCode(totp.secret, Math.floor(Date.now() / 30000)),
        })).statusCode).toBe(401)

        vi.setSystemTime(new Date('2026-12-07T10:01:05Z'))
        const first = await signIn('ana')

        expect(first.cookie).toBe('')
        expect(first.response.json().secondFactor).toMatchObject({
            totp: true,
            passkey: false,
        })

        const token = first.response.json().secondFactor.token
        const code = totpCode(totp.secret, Math.floor(Date.now() / 30000))

        expect((await request('POST', '/api/login/second-factor', null, {
            token,
            code: '000000',
        })).statusCode).toBe(401)

        const done = await request('POST', '/api/login/second-factor', null, {
            token,
            code,
        })

        expect(done.statusCode, done.body).toBe(200)
        expect(context.cookieOf(done)).not.toBe('')

        const replay = await signIn('ana')

        expect((await request('POST', '/api/login/second-factor', null, {
            token: replay.response.json().secondFactor.token,
            code,
        })).statusCode).toBe(401)

        const recovery = await request('POST', '/api/login/second-factor', null, {
            token: replay.response.json().secondFactor.token,
            code: totp.recoveryCodes[0].toUpperCase(),
        })

        expect(recovery.statusCode, recovery.body).toBe(200)
        expect(recovery.json().recoveryLeft).toBe(9)

        const again = await signIn('ana')

        expect((await request('POST', '/api/login/second-factor', null, {
            token: again.response.json().secondFactor.token,
            code: totp.recoveryCodes[0],
        })).statusCode).toBe(401)
    })

    it('asks for a recent sign-in before changing how one signs in', async () => {
        vi.useFakeTimers({
            toFake: ['Date'],
        })
        vi.setSystemTime(new Date('2026-12-07T10:00:00Z'))
        const { request, cookie } = await withUser()

        vi.setSystemTime(new Date('2026-12-07T10:20:00Z'))

        expect((await request('GET', '/api/account', cookie)).json().fresh).toBe(false)
        expect((await request('POST', '/api/account/totp/start', cookie)).statusCode).toBe(403)
        expect((await request('POST', '/api/account/passkeys/options', cookie)).statusCode).toBe(403)
        expect((await request('GET', '/api/settings/users', cookie)).statusCode).toBe(200)
        expect((await request('POST', '/api/settings/users', cookie, {
            name: 'eve',
            password,
            admin: true,
        })).statusCode).toBe(403)
        expect((await request('POST', '/api/settings/users/ana/reset-second-factor', cookie)).statusCode).toBe(403)
    })

    it('sends users without a second step to set one up when it is required', async () => {
        const context = await withUser()
        const { request, signIn } = context
        await request('POST', '/api/settings/users', context.cookie, {
            name: 'bob',
            password,
        })
        const bob = (await signIn('bob')).cookie

        expect((await request('PUT', '/api/settings/security', context.cookie, {
            requireSecondFactor: true,
        })).json().requireSecondFactor).toBe(true)
        expect((await request('GET', '/api/session', bob)).json().user).toBeNull()
        expect((await request('GET', '/api/session', context.cookie)).json().user).toBe('ana')

        const { response, cookie } = await signIn('ana')

        expect(response.json().level).toBe('enroll')
        expect((await request('GET', '/api/connections', cookie)).json()).toMatchObject({
            enroll: true,
        })
        expect((await request('GET', '/api/account', cookie)).statusCode).toBe(200)

        const totp = await enableTotp({
            ...context,
            cookie,
        })

        expect(totp.recoveryCodes).toHaveLength(10)
        expect((await request('GET', '/api/connections', cookie)).statusCode).toBe(200)
        expect((await request('POST', '/api/account/totp/disable', cookie, {
            code: totp.recoveryCodes[1],
        })).json().error).toContain('required')
    })

    it('lets an administrator reset a lost second step', async () => {
        const context = await withUser()
        await enableTotp(context)
        await context.request('POST', '/api/settings/users', context.cookie, {
            name: 'bob',
            password,
            admin: true,
        })
        const bob = (await context.signIn('bob')).cookie
        const reset = await context.request('POST', '/api/settings/users/ana/reset-second-factor', bob)

        expect(reset.json().users.find((user: {
            name: string
        }) => user.name === 'ana')).toMatchObject({
            totp: false,
        })
        expect((await context.signIn('ana')).cookie).not.toBe('')
    })
})

describe('the command line client', () => {
    it('signs in with a code from the authenticator app and explains what is missing', async () => {
        const context = setup()
        await context.request('POST', '/api/settings/users', null, {
            name: 'ana',
            password,
            admin: true,
        })
        const cookie = (await context.signIn('ana')).cookie
        await context.request('POST', '/api/settings/users', cookie, {
            name: 'bob',
            password,
        })
        const started = (await context.request('POST', '/api/account/totp/start', cookie)).json()
        const step = Math.floor(Date.now() / 30000)
        await context.request('POST', '/api/account/totp/confirm', cookie, {
            code: totpCode(started.secret, step),
        })
        const origin = await context.app.listen({
            host: '127.0.0.1',
            port: 0,
        })
        const env = (extra: Record<string, string> = {}) => ({
            STRATA_USER: 'ana',
            STRATA_PASSWORD: password,
            ...extra,
        })

        await expect(cliSignIn(origin, env())).rejects.toThrow('set STRATA_TOTP')
        await expect(cliSignIn(origin, env({
            STRATA_TOTP: '000000',
        }))).rejects.toThrow('Wrong code')
        await expect(cliSignIn(origin, env({
            STRATA_PASSWORD: 'wrong password',
        }))).rejects.toThrow('Wrong name or password')

        const session = await cliSignIn(origin, env({
            STRATA_TOTP: totpCode(started.secret, step + 1),
        }))

        expect((await context.request('GET', '/api/session', session)).json().user).toBe('ana')
        expect(await cliSignIn(origin, {})).toBeNull()

        await context.request('PUT', '/api/settings/security', cookie, {
            requireSecondFactor: true,
        })

        await expect(cliSignIn(origin, env({
            STRATA_USER: 'bob',
        }))).rejects.toThrow('has to set up a passkey')
    })
})

describe('passkeys', () => {
    it('registers a passkey and signs in with it without a password', async () => {
        const { app, request, cookie, signIn } = await (async () => {
            const context = setup()
            await context.request('POST', '/api/settings/users', null, {
                name: 'ana',
                password,
                admin: true,
            })

            return {
                ...context,
                cookie: (await context.signIn('ana')).cookie,
            }
        })()
        const key = softAuthenticator('http://localhost')
        const options = (await request('POST', '/api/account/passkeys/options', cookie)).json()

        expect(options.options.rp.id).toBe('localhost')

        const foreign = await request('POST', '/api/account/passkeys', cookie, {
            challengeId: options.challengeId,
            label: 'Laptop',
            response: key.register(options.options, 'https://evil.example.test'),
        })

        expect(foreign.statusCode).toBe(400)

        const fresh = (await request('POST', '/api/account/passkeys/options', cookie)).json()
        const added = await request('POST', '/api/account/passkeys', cookie, {
            challengeId: fresh.challengeId,
            label: 'Laptop',
            response: key.register(fresh.options),
        })

        expect(added.statusCode, added.body).toBe(200)
        expect((await request('GET', '/api/account', cookie)).json().passkeys).toEqual([
            expect.objectContaining({
                label: 'Laptop',
                here: true,
            }),
        ])

        const login = (await request('POST', '/api/login/passkey/options')).json()
        const signedIn = await request('POST', '/api/login/passkey', null, {
            challengeId: login.challengeId,
            response: key.authenticate(login.options),
        })

        expect(signedIn.statusCode, signedIn.body).toBe(200)
        expect(signedIn.json().user).toBe('ana')

        const reused = await request('POST', '/api/login/passkey', null, {
            challengeId: login.challengeId,
            response: key.authenticate(login.options),
        })

        expect(reused.statusCode).toBe(400)

        const second = await signIn('ana')

        expect(second.response.json().secondFactor).toMatchObject({
            totp: false,
            passkey: true,
        })

        const token = second.response.json().secondFactor.token
        const stepOptions = (await request('POST', '/api/login/passkey/options', null, {
            token,
        })).json()

        expect(stepOptions.options.allowCredentials).toHaveLength(1)
        expect((await request('POST', '/api/login/passkey', null, {
            challengeId: stepOptions.challengeId,
            token,
            response: key.authenticate(stepOptions.options),
        })).statusCode).toBe(200)

        const stranger = softAuthenticator('http://localhost')
        const strangerOptions = (await request('POST', '/api/login/passkey/options')).json()

        expect((await request('POST', '/api/login/passkey', null, {
            challengeId: strangerOptions.challengeId,
            response: stranger.authenticate(strangerOptions.options),
        })).statusCode).toBe(401)

        const origin = await app.listen({
            host: '127.0.0.1',
            port: 0,
        })

        await expect(cliSignIn(origin, {
            STRATA_USER: 'ana',
            STRATA_PASSWORD: password,
            STRATA_TOTP: '123456',
        })).rejects.toThrow('works only in a browser')
    })
})

describe('single sign-on', () => {
    const withProvider = async (provider: Record<string, unknown>) => {
        const context = setup()
        await context.request('POST', '/api/settings/users', null, {
            name: 'admin',
            password,
            admin: true,
        })
        const cookie = (await context.signIn('admin')).cookie
        const saved = await context.request('POST', '/api/settings/sso', cookie, {
            clientId: 'strata-it',
            clientSecret: 'it-secret',
            ...provider,
        })

        expect(saved.statusCode, saved.body).toBe(200)

        const run = async (id: string, user = idpUser, query = '', sessionCookie: string | null = null) => {
            const start = await context.request('GET', `/api/sso/${id}/start${query}`, sessionCookie)
            const location = String(start.headers.location ?? '')

            if (start.statusCode !== 302) {
                return {
                    start,
                    callback: null,
                    location,
                }
            }

            const ssoCookie = String(start.headers['set-cookie']).split(';')[0]
            const callbackUrl = new URL(authorizeAt(location, user))
            const callback = await context.request('GET', `${callbackUrl.pathname}${callbackUrl.search}`,
                [ssoCookie, sessionCookie].filter((item) => item !== null).join('; '))

            return {
                start,
                callback,
                location,
            }
        }

        const userAfter = async (result: Awaited<ReturnType<typeof run>>) => (await context.request('GET',
            '/api/session', context.cookieOf(result.callback ?? result.start))).json().user

        return {
            ...context,
            cookie,
            saved: saved.json(),
            run,
            userAfter,
        }
    }

    it('signs in with OpenID Connect by a verified e-mail and remembers the account', async () => {
        const { request, cookie, saved, run, userAfter } = await withProvider({
            id: 'corp',
            label: 'Corp',
            issuer: idp,
        })

        expect(saved.providers[0]).toMatchObject({
            id: 'corp',
            secretSet: true,
            callbackUrl: 'http://localhost/api/sso/corp/callback',
        })
        expect(JSON.stringify(saved)).not.toContain('it-secret')

        const unknown = await run('corp')

        expect(unknown.location).toContain(`${idp}/authorize`)
        expect(unknown.location).toContain('code_challenge_method=S256')
        expect(unknown.callback?.body).toContain('/login?error=')
        expect(unknown.callback?.body).toContain('ana%40example.test')

        await request('POST', '/api/settings/users', cookie, {
            name: 'ana',
            email: 'ana@example.test',
        })
        const known = await run('corp', idpUser, '?next=/c/lite')

        expect(known.callback?.body).toContain('url=/c/lite')
        expect(await userAfter(known)).toBe('ana')

        const renamed = await run('corp', {
            ...idpUser,
            email: 'ana.new@example.test',
        })

        expect(await userAfter(renamed)).toBe('ana')

        const unverified = await run('corp', {
            email: 'ana@example.test',
            verified: false,
            subject: 'idp-other',
        })

        expect(unverified.callback?.body).toContain('did%20not%20confirm')
    })

    it('does not connect an administrator or a user with a second step by e-mail', async () => {
        const { request, cookie, run, userAfter } = await withProvider({
            id: 'corp',
            issuer: idp,
        })
        await request('POST', '/api/settings/users', cookie, {
            name: 'boss',
            email: 'boss@example.test',
            password,
            admin: true,
        })
        await request('POST', '/api/settings/users', cookie, {
            name: 'careful',
            email: 'careful@example.test',
            password,
        })
        const careful = await request('POST', '/api/login', null, {
            name: 'careful',
            password,
        })
        const carefulCookie = String(careful.headers['set-cookie']).split(';')[0]
        const enrollment = (await request('POST', '/api/account/totp/start', carefulCookie)).json()
        expect((await request('POST', '/api/account/totp/confirm', carefulCookie, {
            code: totpCode(enrollment.secret, Math.floor(Date.now() / 30000)),
        })).statusCode).toBe(200)

        for (const email of ['boss@example.test', 'careful@example.test']) {
            const result = await run('corp', {
                email,
                verified: true,
                subject: `idp-${email}`,
            })

            expect(result.callback?.body).toContain('not%20connected%20by%20e-mail')
            expect(await userAfter(result)).toBeNull()
        }
    })

    it('refuses a callback from another browser or with a changed state', async () => {
        const { request } = await withProvider({
            id: 'corp',
            issuer: idp,
        })
        const start = await request('GET', '/api/sso/corp/start')
        const ssoCookie = String(start.headers['set-cookie']).split(';')[0]
        const callbackUrl = new URL(authorizeAt(String(start.headers.location)))
        const path = `${callbackUrl.pathname}${callbackUrl.search}`
        const withoutCookie = await request('GET', path)
        const replayed = await request('GET', path, ssoCookie)

        expect(ssoCookie).toMatch(/^strata_sso=.+/)
        expect(withoutCookie.body).toContain('another%20browser')
        expect(String(withoutCookie.headers['set-cookie'])).not.toContain('strata_session=')
        expect(String(replayed.headers['set-cookie'])).not.toContain('strata_session=')
    })

    it('creates users from allowed domains only', async () => {
        const { request, cookie, run, userAfter } = await withProvider({
            id: 'corp',
            issuer: idp,
            allowedDomains: ['example.test'],
            createUsers: true,
            newUserAccess: {
                lite: 'read',
            },
        })
        const outsider = await run('corp', {
            email: 'eve@elsewhere.test',
            verified: true,
            subject: 'idp-eve',
        })

        expect(outsider.callback?.body).toContain('may%20not%20sign%20in')

        const insider = await run('corp', {
            email: 'cyril@example.test',
            verified: true,
            subject: 'idp-cyril',
        })
        const users = (await request('GET', '/api/settings/users', cookie)).json().users

        expect(await userAfter(insider)).toBe('cyril')
        expect(users.find((user: {
            name: string
        }) => user.name === 'cyril')).toMatchObject({
            admin: false,
            hasPassword: false,
            access: {
                lite: 'read',
            },
        })
    })

    it('signs in with GitHub Enterprise and connects it from the account page', async () => {
        const { request, cookie, run, userAfter } = await withProvider({
            id: 'ghe',
            type: 'github',
            issuer: ghe,
        })
        const linked = await run('ghe', {
            email: '',
            verified: true,
            subject: '4242',
        }, '?link=1', cookie)

        expect(linked.location).toContain(`${ghe}/login/oauth/authorize`)
        expect(linked.callback?.body).toContain('/account?linked=GitHub')
        expect((await request('GET', '/api/account', cookie)).json().identities).toEqual([
            expect.objectContaining({
                provider: 'ghe',
                subject: '4242',
            }),
        ])

        const signedIn = await run('ghe', {
            email: '',
            verified: true,
            subject: '4242',
        })

        expect(await userAfter(signedIn)).toBe('admin')
        expect((await request('DELETE', '/api/account/identities/ghe/4242', cookie)).statusCode).toBe(200)

        const byEmail = await run('ghe', {
            email: '',
            verified: true,
            subject: '4343',
        })

        expect(byEmail.callback?.body).toContain('octo%40example.test')
    })
})
