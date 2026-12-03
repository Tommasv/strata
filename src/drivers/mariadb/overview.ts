import { isSnapshotDatabase, isSystemDatabase } from '../../access.js'
import type { CatalogEntry, ServerOverview } from '../types.js'
import { select, type Client } from './client.js'
import { eachDatabase } from './introspect.js'
import { listSnapshots } from './snapshots.js'

export type { CatalogEntry, ServerOverview }

const browsableDatabases = async (client: Client): Promise<string[]> => (await select<{
    name: string
}>(client, 'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME'))
    .map((row) => row.name)
    .filter((name) => ! isSystemDatabase(name) && ! isSnapshotDatabase(name))

export const catalog = async (client: Client): Promise<CatalogEntry[]> => (await eachDatabase(
    await browsableDatabases(client),
    (database) => select<{
        database: string
        table: string
        type: string
        rows: string | null
    }>(client, `
        SELECT TABLE_SCHEMA AS \`database\`, TABLE_NAME AS \`table\`, TABLE_TYPE AS type, TABLE_ROWS AS \`rows\`
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_NAME
    `, [database]),
)).map((row) => ({
    database: row.database,
    table: row.table,
    type: row.type === 'VIEW' ? 'view' : 'table',
    rows: Number(row.rows ?? 0),
}))

export const serverOverview = async (client: Client): Promise<ServerOverview> => {
    const [server] = await select<{
        version: string
    }>(client, 'SELECT VERSION() AS version')
    const [uptime] = await select<{
        Value: string
    }>(client, 'SHOW GLOBAL STATUS LIKE \'Uptime\'')
    const [schemaNames, snapshots] = await Promise.all([
        select<{
            name: string
        }>(client, 'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA'),
        listSnapshots(client),
    ])
    const schemas = await eachDatabase(
        schemaNames
            .map((schema) => schema.name)
            .filter((name) => ! isSystemDatabase(name) && ! isSnapshotDatabase(name)),
        (database) => select<{
            name: string
            size: string | null
            lastChange: string | null
        }>(client, `
            SELECT ? AS name, SUM(DATA_LENGTH + INDEX_LENGTH) AS size,
                MAX(GREATEST(COALESCE(UPDATE_TIME, CREATE_TIME), CREATE_TIME)) AS lastChange
            FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = ?
        `, [database, database]),
    )
    const names = new Set(schemaNames.map((schema) => schema.name))

    return {
        version: server.version,
        uptimeSeconds: Number(uptime?.Value ?? 0),
        databases: schemas
            .map((schema) => {
                const states = snapshots.filter((snapshot) => snapshot.sourceDatabase === schema.name)

                return {
                    name: schema.name,
                    sizeBytes: Number(schema.size ?? 0),
                    lastChange: schema.lastChange,
                    states: states.length,
                    stateBytes: states.reduce((sum, snapshot) => sum + snapshot.sizeBytes, 0),
                }
            })
            .sort((a, b) => b.sizeBytes - a.sizeBytes),
        stateBytes: snapshots.reduce((sum, snapshot) => sum + snapshot.sizeBytes, 0),
        orphanStates: snapshots
            .filter((snapshot) => ! names.has(snapshot.sourceDatabase))
            .map((snapshot) => ({
                id: snapshot.id,
                name: snapshot.name,
                sourceDatabase: snapshot.sourceDatabase,
                sizeBytes: snapshot.sizeBytes,
            })),
    }
}
