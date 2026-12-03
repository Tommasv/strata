import { isSnapshotDatabase, isSystemDatabase } from '../../access.js'
import type { StateSummary } from '../engine.js'
import type { ServerOverview } from '../types.js'
import { select, type PgClient } from './client.js'

export const serverOverview = async (client: PgClient, states: StateSummary[]): Promise<ServerOverview> => {
    const pool = client.pool(client.config.database)
    const [server] = await select<{
        version: string
        uptime: number
    }>(pool, `
        SELECT split_part(current_setting('server_version'), ' ', 1) AS version,
            extract(epoch FROM now() - pg_postmaster_start_time())::float8 AS uptime
    `)
    const databases = await select<{
        name: string
        size: string | null
    }>(pool, `
        SELECT datname AS name,
            CASE WHEN has_database_privilege(oid, 'CONNECT') THEN pg_database_size(oid) END AS size
        FROM pg_database WHERE datallowconn
    `)
    const names = new Set(databases.map((database) => database.name))

    return {
        version: server.version,
        uptimeSeconds: Math.round(server.uptime),
        databases: databases
            .filter((database) => ! isSystemDatabase(database.name, 'postgres')
                && ! isSnapshotDatabase(database.name))
            .map((database) => {
                const own = states.filter((state) => state.sourceDatabase === database.name)

                return {
                    name: database.name,
                    sizeBytes: Number(database.size ?? 0),
                    lastChange: null,
                    states: own.length,
                    stateBytes: own.reduce((sum, state) => sum + state.sizeBytes, 0),
                }
            })
            .sort((a, b) => b.sizeBytes - a.sizeBytes),
        stateBytes: states.reduce((sum, state) => sum + state.sizeBytes, 0),
        orphanStates: states
            .filter((state) => ! names.has(state.sourceDatabase))
            .map((state) => ({
                id: state.id,
                name: state.name,
                sourceDatabase: state.sourceDatabase,
                sizeBytes: state.sizeBytes,
            })),
    }
}
