import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configFilePath, readConfigFile, runtimeSettings, type ConnectionConfig } from './config.js'
import { createApp } from './http/app.js'
import { createSecretBox } from './secrets.js'
import { createSettings } from './settings.js'
import { createStore } from './store.js'
import { createTunnelPool } from './tunnel.js'

const runtime = runtimeSettings()
const store = createStore(join(runtime.dataDir, 'strata.sqlite'))
const settings = createSettings({
    source: readConfigFile(),
    environment: process.env.STRATA_ENVIRONMENT,
    store,
    box: createSecretBox(runtime.dataDir),
})
const tunnels = createTunnelPool<ConnectionConfig>()
const effective = settings.effective()
const config = {
    ...runtime,
    ...effective,
    connections: await tunnels.prepare(effective.connections),
}
const uiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui')
const { app, close } = createApp({
    config,
    store,
    uiDir,
    settings: {
        service: settings,
        tunnels,
    },
})

const shutdown = async () => {
    await close()
    await tunnels.close()
    store.close()
    process.exit(0)
}

process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())

await app.listen({
    port: config.port,
    host: config.listenHost,
})

console.log(`Strata listens on ${config.listenHost}:${config.port} with ${config.connections.length} connection(s)`
    + `${settings.file.connections.length === config.connections.length ? '' : ' (some added in Settings)'}`)
console.log(`Connections file: ${configFilePath()}`)
