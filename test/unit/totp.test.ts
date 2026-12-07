import { describe, expect, it } from 'vitest'
import { parseSsoProvider } from '../../src/sso.js'
import {
    base32Decode,
    base32Encode,
    matchTotp,
    newRecoveryCodes,
    recoveryHash,
    totpCode,
    totpUri,
} from '../../src/totp.js'

const rfcSecret = base32Encode(Buffer.from('12345678901234567890'))

const secret = {
    value: 'secret',
    problem: null,
}

describe('one-time codes', () => {
    it('follows the RFC 6238 test vectors', () => {
        expect(totpCode(rfcSecret, Math.floor(59 / 30))).toBe('287082')
        expect(totpCode(rfcSecret, Math.floor(1111111109 / 30))).toBe('081804')
        expect(totpCode(rfcSecret, Math.floor(2000000000 / 30))).toBe('279037')
        expect(base32Decode(base32Encode(Buffer.from('hello world'))).toString()).toBe('hello world')
    })

    it('accepts the neighbouring step once and refuses replays and other text', () => {
        const now = 1111111109 * 1000
        const step = Math.floor(1111111109 / 30)

        expect(matchTotp(rfcSecret, '081804', null, now)).toBe(step)
        expect(matchTotp(rfcSecret, totpCode(rfcSecret, step - 1), null, now)).toBe(step - 1)
        expect(matchTotp(rfcSecret, '081 804', step, now)).toBeNull()
        expect(matchTotp(rfcSecret, totpCode(rfcSecret, step - 2), null, now)).toBeNull()
        expect(matchTotp(rfcSecret, 'abcdef', null, now)).toBeNull()
    })

    it('writes an otpauth link and recovery codes that ignore case and dashes', () => {
        expect(totpUri('ABC', 'tom', 'Strata')).toBe('otpauth://totp/Strata%3Atom?secret=ABC&issuer=Strata'
            + '&algorithm=SHA1&digits=6&period=30')

        const codes = newRecoveryCodes()

        expect(codes).toHaveLength(10)
        expect(new Set(codes).size).toBe(10)
        expect(codes[0]).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/)
        expect(recoveryHash(codes[0].toUpperCase().replace('-', ' '))).toBe(recoveryHash(codes[0]))
    })
})

describe('sign-in providers', () => {
    const connections = new Set(['app'])

    it('fills defaults for OpenID Connect and GitHub', () => {
        expect(parseSsoProvider({
            id: 'google',
            label: 'Google',
            issuer: 'https://accounts.google.com/',
            clientId: 'client',
        }, secret, 'app', connections)).toMatchObject({
            type: 'oidc',
            issuer: 'https://accounts.google.com',
            scopes: 'openid email profile',
            allowedDomains: [],
            createUsers: false,
            problem: null,
        })
        expect(parseSsoProvider({
            id: 'github',
            type: 'github',
            clientId: 'client',
        }, secret, 'file', connections)).toMatchObject({
            label: 'GitHub',
            issuer: 'https://github.com',
            scopes: 'read:user user:email',
        })
    })

    it('refuses unsafe or incomplete providers', () => {
        const parse = (raw: Record<string, unknown>) => () => parseSsoProvider({
            id: 'corp',
            issuer: 'https://login.example.test',
            clientId: 'client',
            ...raw,
        }, secret, 'app', connections)

        expect(parse({
            id: 'Corp Login',
        })).toThrow('lowercase letters')
        expect(parse({
            issuer: 'http://login.example.test',
        })).toThrow('https')
        expect(parse({
            issuer: 'http://127.0.0.1:9000',
        })).not.toThrow()
        expect(parse({
            createUsers: true,
        })).toThrow('needs allowedDomains')
        expect(parse({
            allowedDomains: ['not a domain'],
        })).toThrow('domains such as')
        expect(parse({
            newUserAccess: {
                other: 'read',
            },
        })).toThrow('connection other is not configured')
        expect(parse({
            scopes: 'email',
        })).toThrow('include openid')
        expect(parseSsoProvider({
            id: 'corp',
            issuer: 'https://login.example.test',
            clientId: 'client',
        }, {
            value: '',
            problem: null,
        }, 'app', connections).problem).toBe('The client secret is missing')
    })
})
