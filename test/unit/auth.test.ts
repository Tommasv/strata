import { describe, expect, it } from 'vitest'
import {
    authenticate,
    createLoginLimiter,
    hashPassword,
    readCookie,
    roleOf,
    sessionCookie,
    verifyPassword,
} from '../../src/auth.js'
import { parseConfigDocument } from '../../src/config.js'
import { safeNext } from '../../src/http/authRoutes.js'

const hash = hashPassword('correct horse battery')

const document = (extra: string) => `
connections:
    - id: app
      host: db
    - id: other
      host: db2
${extra}`

describe('passwords', () => {
    it('verifies only the right password', () => {
        expect(hash).toMatch(/^scrypt\$16384\$8\$1\$/)
        expect(verifyPassword('correct horse battery', hash)).toBe(true)
        expect(verifyPassword('correct horse batterz', hash)).toBe(false)
        expect(verifyPassword('anything', 'plain')).toBe(false)
    })

    it('refuses short passwords', () => {
        expect(() => hashPassword('short')).toThrow('at least 10')
    })

    it('authenticates a known user only', () => {
        const users = [
            {
                name: 'tom',
                passwordHash: hash,
                admin: false,
                access: {},
                email: null,
            },
            {
                name: 'sso',
                passwordHash: null,
                admin: false,
                access: {},
                email: 'sso@example.test',
            },
        ]

        expect(authenticate(users, 'tom', 'correct horse battery')?.name).toBe('tom')
        expect(authenticate(users, 'tom', 'wrong password')).toBeNull()
        expect(authenticate(users, 'ann', 'correct horse battery')).toBeNull()
        expect(authenticate(users, 'sso', '')).toBeNull()
    })
})

describe('sessions and roles', () => {
    it('reads the session cookie and writes a strict one', () => {
        expect(readCookie('a=1; strata_session=abc=; b=2', 'strata_session')).toBe('abc=')
        expect(readCookie(undefined, 'strata_session')).toBeNull()
        expect(sessionCookie('t', 60, true))
            .toBe('strata_session=t; Path=/; HttpOnly; SameSite=Strict; Max-Age=60; Secure')
        expect(sessionCookie('t', 60, false)).not.toContain('Secure')
    })

    it('gives everything without a viewer and falls back to the wildcard', () => {
        const session = {
            level: 'full' as const,
            sessionHash: 'hash',
            signedInAt: '2026-12-07T10:00:00.000Z',
        }
        const viewer = {
            ...session,
            name: 'tom',
            admin: false,
            access: {
                app: 'write' as const,
                '*': 'read' as const,
            },
        }

        expect(roleOf(null, 'app')).toBe('write')
        expect(roleOf(viewer, 'app')).toBe('write')
        expect(roleOf(viewer, 'other')).toBe('read')
        expect(roleOf({
            ...session,
            name: 'ann',
            admin: false,
            access: {
                app: 'read',
            },
        }, 'other')).toBeNull()
    })

    it('blocks after too many failures until the window passes', () => {
        let now = 0
        const limiter = createLoginLimiter(2, 1000, () => now)

        limiter.failed(['k'])
        expect(limiter.blocked(['k'])).toBe(false)
        limiter.failed(['k'])
        expect(limiter.blocked(['k', 'x'])).toBe(true)
        now = 1500
        expect(limiter.blocked(['k'])).toBe(false)
        limiter.failed(['k'])
        limiter.reset('k')
        expect(limiter.blocked(['k'])).toBe(false)
    })

    it('keeps at most the given number of keys and forgets the oldest', () => {
        const limiter = createLoginLimiter(1, 1000, () => 0, 3)

        for (const key of ['a', 'b', 'c', 'd']) {
            limiter.failed([key])
        }

        expect(['a', 'b', 'c', 'd'].map((key) => limiter.blocked([key]))).toEqual([false, true, true, true])
    })
})

describe('the page after signing in', () => {
    it('stays on this site', () => {
        expect(safeNext('/c/lite?db=shop')).toBe('/c/lite?db=shop')

        for (const next of ['//evil.test', '/\\evil.test', '/\t/evil.test', '/\n/evil.test', '/x\\y', 'https://evil.test',
            '/login', '/api/session', 42]) {
            expect(safeNext(next)).toBe('/')
        }
    })
})

describe('environment and users in the config', () => {
    it('is local without users by default', () => {
        const config = parseConfigDocument(document(''))

        expect(config.environment).toBe('local')
        expect(config.users).toEqual([])
        expect(config.sessionHours).toBe(12)
    })

    it('parses users with roles per connection', () => {
        const config = parseConfigDocument(document(`
environment: production
allowedHosts: [db.example.com]
users:
    - name: tom
      passwordHash: '${hash}'
      access: {app: write, '*': read}
`))

        expect(config.environment).toBe('production')
        expect(config.users[0].access).toEqual({
            app: 'write',
            '*': 'read',
        })
    })

    it('needs a public host name in production and starts there without users for the setup', () => {
        expect(() => parseConfigDocument(document('environment: production'))).toThrow('allowedHosts')
        expect(parseConfigDocument(document('environment: production\nallowedHosts: [db.example.test]')).users)
            .toEqual([])
        expect(() => parseConfigDocument(document(`
users:
    - {name: tom, passwordHash: '${hash}', access: {app: read}}
`), 'production')).toThrow('allowedHosts')
        expect(() => parseConfigDocument(document('environment: staging'))).toThrow('local or production')
    })

    it('rejects unknown connections, roles and plain passwords', () => {
        expect(() => parseConfigDocument(document(`
users:
    - {name: tom, passwordHash: '${hash}', access: {missing: read}}
`))).toThrow('missing is not configured')
        expect(() => parseConfigDocument(document(`
users:
    - {name: tom, passwordHash: '${hash}', access: {app: admin}}
`))).toThrow('read or write')
        expect(() => parseConfigDocument(document(`
users:
    - {name: tom, passwordHash: secret, access: {app: read}}
`))).toThrow('hash-password')
        expect(parseConfigDocument(document(`
users:
    - {name: tom, email: Tom@Example.test, access: {app: read}}
`)).users[0]).toMatchObject({
            passwordHash: null,
            email: 'tom@example.test',
        })
        expect(() => parseConfigDocument(document(`
users:
    - {name: tom, email: nope, access: {app: read}}
`))).toThrow('e-mail address')
        expect(() => parseConfigDocument(document(`
sso:
    - {id: corp, issuer: 'https://login.example.test', clientId: x, clientSecretEnv: STRATA_TEST_MISSING}
    - {id: corp, issuer: 'https://login.example.test', clientId: y}
`))).toThrow('ids must be unique')
        expect(parseConfigDocument(document(`
requireSecondFactor: true
sso:
    - {id: corp, issuer: 'https://login.example.test', clientId: x}
`))).toMatchObject({
            requireSecondFactor: true,
            sso: [
                expect.objectContaining({
                    id: 'corp',
                    origin: 'file',
                    problem: 'Set clientSecretEnv or clientSecretFile',
                }),
            ],
        })
    })
})
