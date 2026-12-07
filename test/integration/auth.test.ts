import { mkdirSync, rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/auth.js'
import { createApp } from '../../src/http/app.js'
import { createStore } from '../../src/store.js'
import { headers, sqliteDirectory, testConfig } from './helpers.js'

const password = 'integration password'
const base = testConfig()
const store = createStore(':memory:')
const { app, close } = createApp({
    config: {
        ...base,
        users: [
            {
                name: 'reader',
                passwordHash: hashPassword(password),
                admin: false,
                email: null,
                access: {
                    lite: 'read',
                },
            },
            {
                name: 'writer',
                passwordHash: hashPassword(password),
                admin: false,
                email: null,
                access: {
                    '*': 'write',
                },
            },
        ],
    },
    store,
    uiDir: null,
})

const request = (method: 'GET' | 'POST', url: string, cookie: string | null = null, payload?: object) =>
    app.inject({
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

const signIn = async (name: string, secret = password) => {
    const response = await request('POST', '/api/login', null, {
        name,
        password: secret,
    })

    return {
        response,
        cookie: String(response.headers['set-cookie'] ?? '').split(';')[0],
    }
}

beforeAll(() => {
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
})

afterAll(async () => {
    await close()
    store.close()
    rmSync(`${sqliteDirectory}/strata_it_auth.sqlite`, {
        force: true,
    })
})

describe('signing in', () => {
    it('asks for a sign-in before anything but the session info', async () => {
        const session = (await request('GET', '/api/session')).json()
        const connections = await request('GET', '/api/connections')

        expect(session).toEqual({
            environment: 'local',
            authRequired: true,
            setupRequired: false,
            user: null,
            admin: false,
            level: null,
            providers: [],
        })
        expect(connections.statusCode).toBe(401)
        expect(connections.json().signIn).toBe(true)
        expect((await request('GET', '/api/health')).statusCode).toBe(200)
    })

    it('asks for a sign-in when the path is percent-encoded', async () => {
        const connections = await request('GET', '/%61pi/connections')
        const created = await request('POST', '/%61pi/settings/users', null, {
            name: 'intruder',
            password: 'intruder password',
            admin: true,
            access: {
                '*': 'write',
            },
        })

        expect(connections.statusCode).toBe(401)
        expect(created.statusCode).toBe(401)
        expect((await signIn('intruder', 'intruder password')).response.statusCode).toBe(401)
    })

    it('shows a reader only its connection and refuses writes', async () => {
        const { response, cookie } = await signIn('reader')
        const connections = (await request('GET', '/api/connections', cookie)).json() as Array<{
            id: string
            mode: string
        }>
        const created = await request('POST', '/api/c/lite/databases', cookie, {
            name: 'strata_it_auth',
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(response.headers['set-cookie']).toContain('HttpOnly; SameSite=Strict')
        expect(connections).toEqual([
            expect.objectContaining({
                id: 'lite',
                mode: 'readOnly',
            }),
        ])
        expect((await request('GET', '/api/c/lite/databases', cookie)).statusCode).toBe(200)
        expect((await request('GET', '/api/c/pg/databases', cookie)).statusCode).toBe(404)
        expect(created.statusCode).toBe(403)
        expect(created.json().error).toContain('can only read')
        expect((await request('POST', '/api/c/lite/live/stop', cookie)).statusCode).toBe(403)
        expect((await request('POST', '/api/c/lite/slow/stop', cookie)).statusCode).toBe(403)
        expect((await request('GET', '/api/session', cookie)).json().user).toBe('reader')
    })

    it('lets a writer write and ends the session on sign-out', async () => {
        const { cookie } = await signIn('writer')
        const created = await request('POST', '/api/c/lite/databases', cookie, {
            name: 'strata_it_auth',
        })
        await request('POST', '/api/logout', cookie)

        expect(created.statusCode, created.body).toBe(200)
        expect((await request('GET', '/api/connections', cookie)).statusCode).toBe(401)
    })

    it('blocks guessing after five wrong passwords', async () => {
        const attempts = []

        for (let index = 0; index < 6; index++) {
            attempts.push((await signIn('writer', 'wrong password')).response.statusCode)
        }

        expect(attempts).toEqual([401, 401, 401, 401, 401, 429])
        expect((await signIn('writer')).response.statusCode).toBe(429)
    })
})
