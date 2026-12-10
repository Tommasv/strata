import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/auth.js'
import { createApp } from '../../src/http/app.js'
import { createStore } from '../../src/store.js'
import { headers, sqliteDirectory, testConfig } from './helpers.js'

const password = 'integration password'
const database = 'strata_it_views'
const file = join(sqliteDirectory, `${database}.sqlite`)
const base = `/api/c/lite/db/${database}/tables/orders/views`
const store = createStore(':memory:')
const user = (name: string, admin: boolean, access: Record<string, 'read' | 'write'>) => ({
    name,
    passwordHash: hashPassword(password),
    admin,
    email: null,
    access,
})
const { app, close } = createApp({
    config: {
        ...testConfig(),
        users: [
            user('ana', false, {
                lite: 'read',
            }),
            user('bob', false, {
                lite: 'write',
            }),
            user('root', true, {
                '*': 'write',
            }),
            user('eve', false, {
                it: 'read',
            }),
        ],
    },
    store,
    uiDir: null,
})
const cookies = new Map<string, string>()

const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, name: string, payload?: object) =>
    app.inject({
        method,
        url,
        headers: {
            ...headers,
            cookie: cookies.get(name) ?? '',
        },
        payload,
    })

const state = {
    filters: [
        {
            column: 'status',
            operator: 'eq',
            value: 'paid',
        },
    ],
    sort: 'total',
    direction: 'desc',
    hidden: ['note'],
}

beforeAll(async () => {
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
    rmSync(file, {
        force: true,
    })
    const lite = new Database(file)
    lite.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, total REAL, note TEXT)')
    lite.close()

    for (const name of ['ana', 'bob', 'root', 'eve']) {
        const response = await app.inject({
            method: 'POST',
            url: '/api/login',
            headers,
            payload: {
                name,
                password,
            },
        })
        cookies.set(name, String(response.headers['set-cookie'] ?? '').split(';')[0])
    }
})

afterAll(async () => {
    await close()
    store.close()
    rmSync(file, {
        force: true,
    })
})

describe('saved table views', () => {
    it('saves a private view only its owner sees', async () => {
        const saved = await request('POST', base, 'ana', {
            name: '  Paid   orders ',
            state,
        })

        expect(saved.statusCode).toBe(200)
        expect(saved.json()).toMatchObject({
            name: 'Paid orders',
            owner: 'ana',
            shared: false,
            mine: true,
            editable: true,
            state,
        })
        expect((await request('GET', base, 'ana')).json().map((view: {
            name: string
        }) => view.name)).toEqual(['Paid orders'])
        expect((await request('GET', base, 'bob')).json()).toEqual([])
        expect((await request('PUT', `${base}/${saved.json().id}`, 'bob', {
            name: 'Mine now',
        })).statusCode).toBe(404)
    })

    it('shares a view that others can open but not change', async () => {
        const saved = (await request('POST', base, 'ana', {
            name: 'Big orders',
            shared: true,
            state: {
                filters: [],
                sort: 'total',
                direction: 'desc',
                hidden: [],
            },
        })).json()
        const seen = (await request('GET', base, 'bob')).json()

        expect(seen).toEqual([expect.objectContaining({
            id: saved.id,
            owner: 'ana',
            mine: false,
            editable: false,
        })])
        expect((await request('PUT', `${base}/${saved.id}`, 'bob', {
            name: 'Changed',
        })).statusCode).toBe(403)
        expect((await request('DELETE', `${base}/${saved.id}`, 'bob')).statusCode).toBe(403)

        const renamed = await request('PUT', `${base}/${saved.id}`, 'root', {
            name: 'Largest orders',
        })

        expect(renamed.json()).toMatchObject({
            name: 'Largest orders',
            owner: 'ana',
            shared: true,
            editable: true,
        })
    })

    it('updates, unshares and deletes the owner\'s view', async () => {
        const saved = (await request('POST', base, 'bob', {
            name: 'Drafts',
            shared: true,
            state,
        })).json()
        const updated = (await request('PUT', `${base}/${saved.id}`, 'bob', {
            shared: false,
            state: {
                ...state,
                direction: 'asc',
            },
        })).json()

        expect(updated).toMatchObject({
            name: 'Drafts',
            shared: false,
            state: {
                direction: 'asc',
            },
        })
        expect((await request('GET', base, 'ana')).json().some((view: {
            id: number
        }) => view.id === saved.id)).toBe(false)
        expect((await request('DELETE', `${base}/${saved.id}`, 'bob')).statusCode).toBe(200)
        expect((await request('GET', base, 'bob')).json().some((view: {
            id: number
        }) => view.id === saved.id)).toBe(false)
    })

    it('refuses duplicate names, unknown columns and invalid filters', async () => {
        const duplicate = await request('POST', base, 'ana', {
            name: 'paid orders',
            state,
        })
        const unknown = await request('POST', base, 'ana', {
            name: 'Unknown',
            state: {
                ...state,
                hidden: ['secret'],
            },
        })
        const invalid = await request('POST', base, 'ana', {
            name: 'Invalid',
            state: {
                ...state,
                filters: [
                    {
                        column: 'status',
                        operator: 'raw',
                        value: '1 = 1',
                    },
                ],
            },
        })
        const unnamed = await request('POST', base, 'ana', {
            name: '   ',
            state,
        })

        expect(duplicate.statusCode).toBe(409)
        expect(unknown.statusCode).toBe(400)
        expect(unknown.json().error).toBe('Unknown column secret')
        expect(invalid.statusCode).toBe(400)
        expect(unnamed.statusCode).toBe(400)
    })

    it('keeps users without access to the connection out', async () => {
        expect((await request('GET', base, 'eve')).statusCode).toBe(404)
        expect((await request('POST', base, 'eve', {
            name: 'Sneaky',
            state,
        })).statusCode).toBe(404)
    })

    it('keeps views of other tables apart', async () => {
        expect((await request('GET', `/api/c/lite/db/${database}/tables/missing/views`, 'ana')).statusCode)
            .toBe(404)
    })
})
