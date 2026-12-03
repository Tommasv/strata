import type { PoolConnection } from 'mysql2/promise'
import { qualified, quoteIdentifier } from '../../sql.js'
import { select } from './client.js'
import {
    copyTablesLocked,
    createDefinitions,
    createTable,
    dropDefinition,
    readMeta,
    readState,
    SnapshotError,
    tablesIn,
    writeMeta,
    type Definition,
    type Journal,
    type Progress,
    type SchemaState,
} from './snapshots.js'

export const retargetDefinitions = (definitions: Definition[], from: string, to: string): Definition[] =>
    definitions.map((definition) => ({
        ...definition,
        sql: definition.sql.replaceAll(`${quoteIdentifier(from)}.`, `${quoteIdentifier(to)}.`),
    }))

const assertMissing = async (connection: PoolConnection, database: string): Promise<void> => {
    const rows = await select(connection, 'SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [
        database,
    ])

    if (rows.length > 0) {
        throw new SnapshotError(`Database ${database} already exists`)
    }
}

const createLike = async (connection: PoolConnection, database: string, state: SchemaState): Promise<void> => {
    await connection.query(
        `CREATE DATABASE ${quoteIdentifier(database)} CHARACTER SET ${state.charset} COLLATE ${state.collation}`,
    )
}

export type DuplicateRequest = {
    source: string
    target: string
    transform?: (connection: PoolConnection, state: SchemaState) => Promise<void>
}

export const duplicateDatabase = async (
    connection: PoolConnection,
    request: DuplicateRequest,
    journal: Journal,
    progress: Progress,
    isCancelled: () => boolean,
): Promise<void> => {
    await assertMissing(connection, request.target)
    progress('reading schema', null, 0, 0)
    const state = await readState(connection, request.source)
    journal('creating-target', {
        targetDatabase: request.target,
    })
    await createLike(connection, request.target, state)

    for (const table of state.tables) {
        await createTable(connection, request.target, table)
    }

    await copyTablesLocked(connection, request.source, request.target, state.tables, progress, isCancelled)

    if (request.transform !== undefined) {
        progress('anonymizing', null, 0, 0)
        await request.transform(connection, state)
    }

    progress('recreating views, routines, triggers and events', null, state.tables.length, state.tables.length)
    await createDefinitions(connection, request.target,
        retargetDefinitions(state.definitions, request.source, request.target))
    journal('done', {
        targetDatabase: request.target,
    })
}

export const renameDatabase = async (connection: PoolConnection, source: string, target: string): Promise<void> => {
    await assertMissing(connection, target)
    const state = await readState(connection, source)
    const tables = state.tables.map((table) => table.name)
    await createLike(connection, target, state)
    let moved = false

    try {
        for (const definition of [...state.definitions].reverse()) {
            await dropDefinition(connection, source, definition)
        }

        if (tables.length > 0) {
            await connection.query(`RENAME TABLE ${tables.map((table) => `${qualified(source, table)} TO `
                + qualified(target, table)).join(', ')}`)
        }

        moved = true
        await createDefinitions(connection, target, retargetDefinitions(state.definitions, source, target))
    } catch (error) {
        if (moved) {
            for (const definition of state.definitions) {
                await dropDefinition(connection, target, definition).catch(() => undefined)
            }

            const present = await tablesIn(connection, target)

            if (present.length > 0) {
                await connection.query(`RENAME TABLE ${present.map((table) => `${qualified(target, table)} TO `
                    + qualified(source, table)).join(', ')}`)
            }
        }

        await createDefinitions(connection, source, state.definitions).catch(() => undefined)

        if ((await tablesIn(connection, target)).length === 0) {
            await connection.query(`DROP DATABASE ${quoteIdentifier(target)}`)
        }

        throw error
    }

    const leftovers = await select(connection, `
        SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?
        UNION ALL SELECT 1 FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?
        UNION ALL SELECT 1 FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?
    `, [source, source, source])

    if (leftovers.length > 0) {
        throw new SnapshotError(`${source} still contains objects after the move; it was left in place`)
    }

    await connection.query(`DROP DATABASE ${quoteIdentifier(source)}`)
}

export const retargetSnapshots = async (
    connection: PoolConnection,
    storages: string[],
    from: string,
    to: string,
): Promise<void> => {
    for (const storage of storages) {
        const meta = await readMeta(connection, storage)

        if (meta !== null && meta.sourceDatabase === from) {
            await writeMeta(connection, storage, {
                ...meta,
                sourceDatabase: to,
                definitions: retargetDefinitions(meta.definitions, from, to),
            })
        }
    }
}
