import type { ConnectionConfig } from '../config.js'
import type { Engine } from './engine.js'
import { createMariadbEngine } from './mariadb/engine.js'
import { createPostgresEngine } from './postgres/engine.js'
import { createSqliteEngine } from './sqlite/engine.js'

export const createEngine = (config: ConnectionConfig, dataDir: string): Engine => {
    if (config.engine === 'sqlite') {
        return createSqliteEngine(config, dataDir)
    }

    return config.engine === 'postgres' ? createPostgresEngine(config) : createMariadbEngine(config)
}
