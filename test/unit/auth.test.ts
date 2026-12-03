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
            },
        ]

        expect(authenticate(users, 'tom', 'correct horse battery')?.name).toBe('tom')
        expect(authenticate(users, 'tom', 'wrong password')).toBeNull()
        expect(authenticate(users, 'ann', 'correct horse battery')).toBeNull()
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
        const viewer = {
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

    it('needs users and a public host name in production', () => {
        expect(() => parseConfigDocument(document('environment: production'))).toThrow('at least one user')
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
    })
})
