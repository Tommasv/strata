import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Role, UserConfig } from './config.js'

export type Viewer = {
    name: string
    access: Record<string, Role>
    admin: boolean
    level: 'full' | 'enroll'
    sessionHash: string
    signedInAt: string
}

const cost = 16384
const blockSize = 8
const parallelism = 1
const keyLength = 32

const viewerStorage = new AsyncLocalStorage<Viewer | null>()

export const runAs = <T>(viewer: Viewer | null, work: () => T): T => viewerStorage.run(viewer, work)

export const currentViewer = (): Viewer | null => viewerStorage.getStore() ?? null

export const roleOf = (viewer: Viewer | null, connection: string): Role | null => viewer === null
    ? 'write'
    : viewer.access[connection] ?? viewer.access['*'] ?? null

export const currentRole = (connection: string): Role | null => roleOf(currentViewer(), connection)

export const isAdmin = (viewer: Viewer | null): boolean => viewer === null || viewer.admin

export const hashPassword = (password: string): string => {
    if (password.length < 10) {
        throw new Error('Use a password of at least 10 characters')
    }

    const salt = randomBytes(16)
    const key = scryptSync(password, salt, keyLength, {
        N: cost,
        r: blockSize,
        p: parallelism,
    })

    return ['scrypt', cost, blockSize, parallelism, salt.toString('base64'), key.toString('base64')].join('$')
}

export const verifyPassword = (password: string, stored: string): boolean => {
    const [scheme, n, r, p, salt, key] = stored.split('$')

    if (scheme !== 'scrypt' || salt === undefined || key === undefined) {
        return false
    }

    const expected = Buffer.from(key, 'base64')
    const actual = scryptSync(password, Buffer.from(salt, 'base64'), expected.length, {
        N: Number(n),
        r: Number(r),
        p: Number(p),
        maxmem: 256 * Number(n) * Number(r),
    })

    return expected.length > 0 && timingSafeEqual(actual, expected)
}

const decoyHash = hashPassword(randomBytes(24).toString('base64'))

export const authenticate = <T extends UserConfig>(users: T[], name: string, password: string): T | null => {
    const user = users.find((item) => item.name === name)
    const valid = verifyPassword(password, user?.passwordHash ?? decoyHash)

    return user !== undefined && user.passwordHash !== null && valid ? user : null
}

export const newToken = (): string => randomBytes(32).toString('base64url')

export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

export const cookieName = 'strata_session'

export const readCookie = (header: string | undefined, name: string): string | null => {
    for (const part of (header ?? '').split(';')) {
        const [key, ...value] = part.trim().split('=')

        if (key === name) {
            return value.join('=')
        }
    }

    return null
}

export const sessionCookie = (token: string, maxAgeSeconds: number, secure: boolean): string => [
    `${cookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
    ...secure ? ['Secure'] : [],
].join('; ')

export type LoginLimiter = {
    blocked: (keys: string[]) => boolean
    failed: (keys: string[]) => void
    reset: (key: string) => void
}

export const createLoginLimiter = (attempts: number, windowMs: number, now = () => Date.now(), maxKeys = 100000):
    LoginLimiter => {
    const failures = new Map<string, number[]>()

    const recent = (key: string): number[] => {
        const kept = (failures.get(key) ?? []).filter((time) => time > now() - windowMs)

        if (kept.length === 0) {
            failures.delete(key)
        } else {
            failures.set(key, kept)
        }

        return kept
    }

    return {
        blocked: (keys) => keys.some((key) => recent(key).length >= attempts),
        failed: (keys) => {
            if (failures.size + keys.length > maxKeys) {
                for (const key of [...failures.keys()]) {
                    recent(key)
                }

                for (const key of [...failures.keys()].slice(0, Math.max(0, failures.size + keys.length - maxKeys))) {
                    failures.delete(key)
                }
            }

            for (const key of keys) {
                failures.set(key, [...recent(key), now()])
            }
        },
        reset: (key) => {
            failures.delete(key)
        },
    }
}
