import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/auth.js'
import type { ConnectionConfig } from '../../src/config.js'
import { createApp } from '../../src/http/app.js'
import { createSecretBox } from '../../src/secrets.js'
import { createSettings } from '../../src/settings.js'
import { createStore } from '../../src/store.js'
import { createTunnelPool } from '../../src/tunnel.js'
import { headers, host } from './helpers.js'

const password = 'integration password'
const dataDir = mkdtempSync(join(tmpdir(), 'strata-it-settings-'))
const store = createStore(':memory:')
const source = `
users:
    - name: admin
      passwordHash: '${hashPassword(password)}'
      admin: true
      access:
          '*': write
    - name: reader
      passwordHash: '${hashPassword(password)}'
      access:
          '*': read
connections:
    - id: it
      label: Integration
      host: ${host}
      user: root
      password: ''
`
const settings = createSettings({
    source,
    store,
    box: createSecretBox(dataDir),
})
const tunnels = createTunnelPool<ConnectionConfig>()
const effective = settings.effective()
const { app, close } = createApp({
    config: {
        dataDir,
        port: 0,
        listenHost: '127.0.0.1',
        ...effective,
        connections: await tunnels.prepare(effective.connections),
    },
    store,
    uiDir: null,
    settings: {
        service: settings,
        tunnels,
    },
})

const added = {
    id: 'added',
    label: 'Added in the app',
    engine: 'mariadb',
    host,
    user: 'root',
    password: '',
    environment: 'staging',
}

type Listed = {
    id: string
}

let adminCookie = ''
let readerCookie = ''

const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object) =>
    app.inject({
        method,
        url,
        headers: {
            ...headers,
            cookie,
        },
        payload,
    })

const signIn = async (name: string): Promise<string> => {
    const response = await app.inject({
        method: 'POST',
        url: '/api/login',
        headers,
        payload: {
            name,
            password,
        },
    })

    return String(response.headers['set-cookie'] ?? '').split(';')[0]
}

beforeAll(async () => {
    adminCookie = await signIn('admin')
    readerCookie = await signIn('reader')
})

afterAll(async () => {
    await close()
    await tunnels.close()
    store.close()
    rmSync(dataDir, {
        recursive: true,
        force: true,
    })
})

describe('settings access', () => {
    it('lets only an administrator read or change settings', async () => {
        expect((await request('GET', '/api/session', adminCookie)).json().admin).toBe(true)
        expect((await request('GET', '/api/session', readerCookie)).json().admin).toBe(false)
        expect((await request('GET', '/api/settings', readerCookie)).statusCode).toBe(403)
        expect((await request('POST', '/api/settings/connections', readerCookie, added)).statusCode).toBe(403)
        expect((await request('GET', '/api/settings', adminCookie)).statusCode).toBe(200)
    })
})

describe('sidebar layout', () => {
    it('keeps a layout per user, also for read-only users, and records opened databases', async () => {
        const layout = {
            pinned: ['shop'],
            groups: [
                {
                    id: 'clients',
                    name: 'Clients',
                    databases: ['crm', 'blog'],
                },
            ],
            sort: 'manual',
            order: ['wiki', 'shop_*', 'shop_test'],
        }
        const saved = await request('PUT', '/api/c/it/sidebar', readerCookie, layout)
        const opened = await request('POST', '/api/c/it/db/crm/opened', readerCookie)

        expect(saved.statusCode, saved.body).toBe(200)
        expect(opened.statusCode, opened.body).toBe(200)
        expect((await request('GET', '/api/c/it/sidebar', readerCookie)).json()).toEqual({
            ...layout,
            opened: opened.json().opened,
        })
        expect(Object.keys(opened.json().opened)).toEqual(['crm'])
        expect((await request('GET', '/api/c/it/sidebar', adminCookie)).json()).toEqual({
            pinned: [],
            groups: [],
            sort: 'name',
            order: [],
            opened: {},
        })
    })

    it('refuses an invalid layout, unknown connections and anonymous visitors', async () => {
        const invalid = await request('PUT', '/api/c/it/sidebar', adminCookie, {
            groups: 'all',
            sort: 'name',
        })

        expect(invalid.statusCode).toBe(400)
        expect((await request('GET', '/api/c/missing/sidebar', adminCookie)).statusCode).toBe(404)
        expect((await request('GET', '/api/c/it/sidebar', '')).statusCode).toBe(401)
    })
})

describe('general settings and AI', () => {
    it('applies a new row limit right away', async () => {
        const response = await request('PUT', '/api/settings/general', adminCookie, {
            resultRowLimit: 3,
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().general.resultRowLimit.value).toBe(3)
        const results = (await request('POST', '/api/c/it/db/information_schema/query', adminCookie, {
            sql: 'SELECT table_name FROM tables LIMIT 10',
        })).json() as Array<{
            rows: unknown[]
            truncated: boolean
        }>

        expect(results[0].rows).toHaveLength(3)
        expect(results[0].truncated).toBe(true)
        expect((await request('PUT', '/api/settings/general', adminCookie, {
            resultRowLimit: -1,
        })).statusCode).toBe(400)
    })

    it('never sends the AI key back', async () => {
        const response = await request('PUT', '/api/settings/ai', adminCookie, {
            apiKey: 'sk-ant-integration-key-9876',
            model: 'claude-opus-5-5',
            effort: 'high',
        })

        expect(response.statusCode, response.body).toBe(200)
        expect(response.body).not.toContain('sk-ant-integration')
        expect(response.json().ai).toMatchObject({
            keySet: true,
            keyHint: '…9876',
        })
        expect((await request('GET', '/api/settings', adminCookie)).body).not.toContain('sk-ant-integration')
    })

    it('turns AI on for a connection of the file', async () => {
        const response = await request('PUT', '/api/settings/connections/it/ai', adminCookie, {
            ai: true,
        })
        const connection = (await request('GET', '/api/connections', adminCookie)).json()
            .find((item: Listed) => item.id === 'it')

        expect(response.statusCode, response.body).toBe(200)
        expect(connection.ai).toBe(true)
    })
})

describe('connections in the app', () => {
    it('tests a connection before it is saved', async () => {
        const good = await request('POST', '/api/settings/connections/test', adminCookie, {
            connection: added,
        })
        const bad = await request('POST', '/api/settings/connections/test', adminCookie, {
            connection: {
                ...added,
                port: 1,
            },
        })

        expect(good.json()).toMatchObject({
            ok: true,
            error: null,
        })
        expect(good.json().databases).toBeGreaterThan(0)
        expect(bad.json().ok).toBe(false)
        expect(bad.json().error).not.toBeNull()
    })

    it('adds a connection that works without a restart', async () => {
        const response = await request('POST', '/api/settings/connections', adminCookie, added)

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().connections.find((item: Listed) => item.id === 'added')).toMatchObject({
            origin: 'app',
            passwordSet: true,
            problem: null,
        })

        const connections = (await request('GET', '/api/connections', adminCookie)).json()
        const databases = await request('GET', '/api/c/added/databases', adminCookie)

        expect(connections.map((item: Listed) => item.id)).toEqual(['it', 'added'])
        expect(connections[1].environment).toBe('staging')
        expect(databases.statusCode, databases.body).toBe(200)
        expect(databases.json().length).toBeGreaterThan(0)
    })

    it('refuses to change a connection of the file', async () => {
        const response = await request('PUT', '/api/settings/connections/it', adminCookie, added)

        expect(response.statusCode).toBe(409)
    })

    it('changes a connection and keeps its password when none is sent', async () => {
        const response = await request('PUT', '/api/settings/connections/added', adminCookie, {
            ...added,
            password: undefined,
            label: 'Renamed',
            mode: 'readWrite',
        })
        const connection = (await request('GET', '/api/connections', adminCookie)).json()
            .find((item: Listed) => item.id === 'added')

        expect(response.statusCode, response.body).toBe(200)
        expect(connection).toMatchObject({
            label: 'Renamed',
            mode: 'readWrite',
        })
        expect((await request('GET', '/api/c/added/databases', adminCookie)).statusCode).toBe(200)
    })

    it('removes a connection', async () => {
        const response = await request('DELETE', '/api/settings/connections/added', adminCookie)

        expect(response.statusCode, response.body).toBe(200)
        expect((await request('GET', '/api/connections', adminCookie)).json()
            .map((item: Listed) => item.id)).toEqual(['it'])
        expect((await request('GET', '/api/c/added/databases', adminCookie)).statusCode).toBe(404)
    })
})
