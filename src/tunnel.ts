import { createHash } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { Client } from 'ssh2'

export type SshSettings = {
    host: string
    port: number
    user: string
    privateKey: string
    passphrase: string | undefined
    hostKey: string | null
}

export type Tunnel = {
    port: number
    check: () => Promise<string | null>
    close: () => Promise<void>
}

export const fingerprint = (key: Buffer): string =>
    `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`

export class HostKeyError extends Error {
}

const connect = (settings: SshSettings, timeoutMs: number): Promise<Client> => new Promise((resolve, reject) => {
    const client = new Client()
    let refused: HostKeyError | null = null

    client.once('ready', () => resolve(client))
    client.once('error', (error) => {
        client.end()
        reject(refused ?? error)
    })
    client.connect({
        host: settings.host,
        port: settings.port,
        username: settings.user,
        privateKey: settings.privateKey,
        passphrase: settings.passphrase,
        readyTimeout: timeoutMs,
        keepaliveInterval: 15000,
        hostVerifier: (key: Buffer) => {
            const presented = fingerprint(key)

            if (settings.hostKey === presented) {
                return true
            }

            refused = new HostKeyError(settings.hostKey === null
                ? `SSH host ${settings.host} presents the key ${presented}; add it as ssh.hostKey after checking it`
                : `SSH host ${settings.host} presents the key ${presented}, not the expected ${settings.hostKey}`)

            return false
        },
    })
})

export const openTunnel = async (
    settings: SshSettings,
    target: {
        host: string
        port: number
    },
    timeoutMs = 10000,
): Promise<Tunnel> => {
    let session: Promise<Client> | null = null

    const ready = (): Promise<Client> => {
        if (session === null) {
            const attempt = connect(settings, timeoutMs)
            session = attempt
            attempt.then((client) => {
                client.once('close', () => {
                    if (session === attempt) {
                        session = null
                    }
                })
            }, () => {
                if (session === attempt) {
                    session = null
                }
            })
        }

        return session
    }

    const sockets = new Set<Socket>()

    const forward = (socket: Socket): void => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => socket.destroy())
        ready().then((client) => client.forwardOut('127.0.0.1', socket.remotePort ?? 0, target.host, target.port,
            (error, channel) => {
                if (error !== undefined && error !== null) {
                    socket.destroy()

                    return
                }

                channel.on('error', () => socket.destroy())
                socket.pipe(channel).pipe(socket)
            }), () => socket.destroy())
    }

    const server: Server = createServer(forward)
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()

    return {
        port: typeof address === 'object' && address !== null ? address.port : 0,
        check: async () => {
            try {
                await ready()

                return null
            } catch (error) {
                return error instanceof HostKeyError
                    ? error.message
                    : `SSH tunnel via ${settings.host}:${settings.port} failed: ${(error as Error).message}`
            }
        },
        close: async () => {
            const current = session
            session = null
            const closed = new Promise<void>((resolve) => server.close(() => resolve()))

            for (const socket of sockets) {
                socket.destroy()
            }

            await closed
            await current?.then((client) => client.end(), () => undefined)
        },
    }
}

type Tunnelable = {
    host: string
    port: number
    problem: string | null
    ssh: SshSettings | null
}

type Prepared<T> = T & {
    remote: {
        host: string
        port: number
    } | null
}

export const prepareConnection = async <T extends Tunnelable>(connection: T): Promise<{
    connection: Prepared<T>
    close: () => Promise<void>
}> => {
    if (connection.ssh === null || connection.problem !== null) {
        return {
            connection: {
                ...connection,
                remote: null,
            },
            close: async () => undefined,
        }
    }

    const tunnel = await openTunnel(connection.ssh, connection)

    return {
        connection: {
            ...connection,
            host: '127.0.0.1',
            port: tunnel.port,
            problem: await tunnel.check(),
            remote: {
                host: connection.host,
                port: connection.port,
            },
        },
        close: tunnel.close,
    }
}

export const presentedHostKey = (problem: string | null): string | null =>
    /presents the key (SHA256:[A-Za-z0-9+/]+)/.exec(problem ?? '')?.[1] ?? null

export const createTunnelPool = <T extends Tunnelable & {
    id: string
}>() => {
    const open = new Map<string, {
        key: string
        connection: Prepared<T>
        close: () => Promise<void>
    }>()

    return {
        prepare: async (connections: T[]): Promise<Array<Prepared<T>>> => {
            const wanted = new Set(connections.map((connection) => connection.id))

            for (const [id, entry] of open) {
                if (! wanted.has(id)) {
                    open.delete(id)
                    await entry.close()
                }
            }

            return Promise.all(connections.map(async (connection) => {
                const key = JSON.stringify(connection)
                const current = open.get(connection.id)

                if (current?.key === key) {
                    return current.connection
                }

                if (current !== undefined) {
                    open.delete(connection.id)
                    await current.close()
                }

                const prepared = await prepareConnection(connection)
                open.set(connection.id, {
                    key,
                    ...prepared,
                })

                return prepared.connection
            }))
        },
        close: async () => {
            const entries = [...open.values()]
            open.clear()
            await Promise.all(entries.map((entry) => entry.close()))
        },
    }
}

export type TunnelPool<T extends Tunnelable & {
    id: string
}> = ReturnType<typeof createTunnelPool<T>>
