import { connect } from 'node:net'
import { Server, utils } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '../../src/config.js'
import { createApp } from '../../src/http/app.js'
import { createStore } from '../../src/store.js'
import { createTunnelPool, fingerprint, type SshSettings } from '../../src/tunnel.js'
import { headers, testConfig } from './helpers.js'

const hostKey = utils.generateKeyPairSync('ed25519')
const clientKey = utils.generateKeyPairSync('ed25519')
const allowed = utils.parseKey(clientKey.public)
const presented = utils.parseKey(hostKey.public)
let forwarded = 0

if (allowed instanceof Error || presented instanceof Error) {
    throw new Error('Generated keys do not parse')
}

const server = new Server({
    hostKeys: [hostKey.private],
}, (client) => {
    client.on('authentication', (context) => {
        if (context.method !== 'publickey' || context.username !== 'tunnel'
            || ! allowed.getPublicSSH().equals(context.key.data)) {
            context.reject(['publickey'])

            return
        }

        if (context.signature === undefined || context.blob === undefined) {
            context.accept()

            return
        }

        if (allowed.verify(context.blob, context.signature, context.hashAlgo) === true) {
            context.accept()
        } else {
            context.reject()
        }
    })
    client.on('ready', () => {
        client.on('tcpip', (accept, _reject, info) => {
            forwarded++
            const channel = accept()
            const socket = connect(info.destPort, info.destIP)
            socket.on('error', () => channel.close())
            channel.pipe(socket).pipe(channel)
        })
    })
    client.on('error', () => undefined)
})

const settings = (hostKeyFingerprint: string | null): SshSettings => ({
    host: '127.0.0.1',
    port: (server.address() as {
        port: number
    }).port,
    user: 'tunnel',
    privateKey: clientKey.private,
    passphrase: undefined,
    hostKey: hostKeyFingerprint,
})

const closers: Array<() => Promise<void>> = []

beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
})

afterAll(async () => {
    for (const close of closers) {
        await close()
    }

    await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('ssh tunnel', () => {
    it('refuses an unknown host key and names the one it saw', async () => {
        const base = testConfig().connections.filter((connection) => connection.id === 'it')
        const pool = createTunnelPool<ConnectionConfig>()
        closers.push(pool.close)
        const [unknown] = await pool.prepare(base.map((connection) => ({
            ...connection,
            ssh: settings(null),
        })))
        const [wrong] = await pool.prepare(base.map((connection) => ({
            ...connection,
            ssh: settings('SHA256:not-the-key'),
        })))

        expect(unknown.problem).toBe('SSH host 127.0.0.1 presents the key '
            + `${fingerprint(presented.getPublicSSH())}; add it as ssh.hostKey after checking it`)
        expect(wrong.problem).toContain('not the expected SHA256:not-the-key')
    })

    it('reaches the database through the tunnel', async () => {
        const config = testConfig()
        const target = config.connections.find((connection) => connection.id === 'it')
        const tunnels = createTunnelPool<ConnectionConfig>()
        const wanted = config.connections.map((connection) => connection.id === 'it'
            ? {
                ...connection,
                ssh: settings(fingerprint(presented.getPublicSSH())),
            }
            : connection)
        const prepared = await tunnels.prepare(wanted)
        const store = createStore(':memory:')
        const { app, close } = createApp({
            config: {
                ...config,
                connections: prepared,
            },
            store,
            uiDir: null,
        })
        closers.push(async () => {
            await close()
            store.close()
            await tunnels.close()
        })
        const before = forwarded
        const databases = await app.inject({
            method: 'GET',
            url: '/api/c/it/databases',
            headers,
        })
        const connection = (await app.inject({
            method: 'GET',
            url: '/api/connections',
            headers,
        })).json().find((item: {
            id: string
        }) => item.id === 'it')

        expect(prepared.find((item) => item.id === 'it')?.problem).toBeNull()
        expect((await tunnels.prepare(wanted))[0]).toBe(prepared[0])
        expect(databases.statusCode, databases.body).toBe(200)
        expect(databases.json().length).toBeGreaterThan(0)
        expect(forwarded).toBeGreaterThan(before)
        expect(connection).toMatchObject({
            host: target?.host,
            port: 3306,
            via: `tunnel@127.0.0.1:${settings(null).port}`,
        })

        await tunnels.prepare(wanted.filter((connection) => connection.id !== 'it'))
        const refused = await new Promise<boolean>((resolve) => {
            const socket = connect(prepared[0].port, prepared[0].host)
            socket.once('connect', () => {
                socket.destroy()
                resolve(false)
            })
            socket.once('error', () => resolve(true))
        })

        expect(refused).toBe(true)
    })
})
