import { isSnapshotDatabase, isSystemDatabase, snapshotPrefix } from '../../access.js'
import { CancelledError, SnapshotError, storageDatabaseFor } from '../mariadb/snapshots.js'
import type { StateDriver, StateSummary, StateTask, TableComparison } from '../engine.js'
import { ConflictError, DatabaseExistsError, InvalidRequestError, NotFoundError } from '../errors.js'
import { newSalt, type ColumnRule } from '../anonymize.js'
import { applyRules } from './anonymize.js'
import { assertNoSessions, isBusyDatabaseError, otherSessions } from './activity.js'
import { select, serverVersion, type PgClient } from './client.js'
import { databaseExists, listColumns, listTables, resolveTable } from './introspect.js'
import { literal, qualify, quote } from './sql.js'

type StoredTable = {
    name: string
    signature: string
}

type Meta = {
    version: 1
    id: string
    name: string
    note: string
    kind: StateSummary['kind']
    sourceDatabase: string
    createdAt: string
    complete: boolean
    tables: StoredTable[]
}

type State = Meta & {
    storageDatabase: string
    sizeBytes: number
}

type DatabaseProperties = {
    owner: string
    comment: string | null
    settings: string[]
}

export type RestoreDetail = {
    autoDatabase: string
    moved: boolean
    created: boolean
}

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/

const maintenance = (client: PgClient) => client.pool(client.config.database)

const parseMeta = (comment: string | null): Meta | null => {
    if (comment === null) {
        return null
    }

    try {
        const meta = JSON.parse(comment) as Partial<Meta>

        return meta.version === 1 && typeof meta.id === 'string' ? meta as Meta : null
    } catch {
        return null
    }
}

const readMeta = async (client: PgClient, database: string): Promise<Meta | null> => {
    const [row] = await select<{
        comment: string | null
    }>(maintenance(client), `
        SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1
    `, [database])

    return row === undefined ? null : parseMeta(row.comment)
}

const writeMeta = async (client: PgClient, database: string, meta: Meta): Promise<void> => {
    await maintenance(client).query(`COMMENT ON DATABASE ${quote(database)} IS ${literal(JSON.stringify(meta))}`)
}

const copyStrategy = async (client: PgClient): Promise<string> =>
    await serverVersion(client) >= 150000 ? ' STRATEGY FILE_COPY' : ''

const metaOf = (state: State, sourceDatabase: string): Meta => ({
    version: 1,
    id: state.id,
    name: state.name,
    note: state.note,
    kind: state.kind,
    sourceDatabase,
    createdAt: state.createdAt,
    complete: state.complete,
    tables: state.tables,
})

const settingList = new RegExp('^[\\w"$. -]+(?:,[\\w"$. -]+)+$')

const busyMessage = (database: string, action: string): string => `${action} needs ${database} without other `
    + 'connections, but an application connected meanwhile; close it and try again.'

const copyDatabase = async (client: PgClient, source: string, target: string, action: string): Promise<void> => {
    try {
        await maintenance(client).query(`CREATE DATABASE ${quote(target)} TEMPLATE ${quote(source)}`
            + await copyStrategy(client))
    } catch (error) {
        if (isBusyDatabaseError(error)) {
            throw new ConflictError(busyMessage(source, action))
        }

        throw error
    }
}

const dropStorage = async (client: PgClient, database: string): Promise<void> => {
    await client.release(database)
    await maintenance(client).query(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`)
}

const signatures = async (client: PgClient, database: string): Promise<StoredTable[]> => {
    const columns = await listColumns(client, database)

    return (await listTables(client, database)).filter((table) => table.type !== 'view').map((table) => ({
        name: table.name,
        signature: (columns.get(table.name) ?? []).map((column) => [
            column.name,
            column.columnType,
            column.nullable ? 'null' : 'not null',
            column.defaultValue ?? '',
        ].join(' ')).join(', '),
    }))
}

const readProperties = async (client: PgClient, database: string): Promise<DatabaseProperties> => {
    const [row] = await select<{
        owner: string
        comment: string | null
        settings: string[] | null
    }>(maintenance(client), `
        SELECT pg_get_userbyid(d.datdba) AS owner, shobj_description(d.oid, 'pg_database') AS comment,
            (SELECT s.setconfig FROM pg_db_role_setting s WHERE s.setdatabase = d.oid AND s.setrole = 0) AS settings
        FROM pg_database d WHERE d.datname = $1
    `, [database])

    return {
        owner: row.owner,
        comment: row.comment,
        settings: row.settings ?? [],
    }
}

const applyProperties = async (client: PgClient, database: string, properties: DatabaseProperties):
    Promise<void> => {
    const statements = [
        `ALTER DATABASE ${quote(database)} OWNER TO ${quote(properties.owner)}`,
        `COMMENT ON DATABASE ${quote(database)} IS ${properties.comment === null ? 'NULL'
            : literal(properties.comment)}`,
        ...properties.settings.map((setting) => {
            const separator = setting.indexOf('=')

            const value = setting.slice(separator + 1)

            return `ALTER DATABASE ${quote(database)} SET ${quote(setting.slice(0, separator))} TO `
                + (settingList.test(value) ? value : literal(value))
        }),
    ]

    for (const statement of statements) {
        await maintenance(client).query(statement).catch(() => undefined)
    }
}

const assertNewName = async (client: PgClient, name: string): Promise<void> => {
    if (! namePattern.test(name)) {
        throw new InvalidRequestError('Use 1–63 letters, digits, underscores or dashes for the database name')
    }

    if (isSystemDatabase(name, 'postgres') || isSnapshotDatabase(name)) {
        throw new InvalidRequestError(`${name} is a reserved name`)
    }

    if (await databaseExists(client, name)) {
        throw new DatabaseExistsError(`Database ${name} already exists`)
    }
}

const assertNotCancelled = (task: StateTask): void => {
    if (task.isCancelled()) {
        throw new CancelledError()
    }
}

export const listStates = async (client: PgClient): Promise<State[]> => {
    const rows = await select<{
        name: string
        comment: string | null
        size: string | null
    }>(maintenance(client), `
        SELECT datname AS name, shobj_description(oid, 'pg_database') AS comment,
            CASE WHEN has_database_privilege(oid, 'CONNECT') THEN pg_database_size(oid) END AS size
        FROM pg_database WHERE starts_with(datname, $1)
    `, [snapshotPrefix])
    const states: State[] = []

    for (const row of rows) {
        const meta = parseMeta(row.comment)

        if (meta !== null) {
            states.push({
                ...meta,
                storageDatabase: row.name,
                sizeBytes: Number(row.size ?? 0),
            })
        }
    }

    return states.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

const countRows = async (client: PgClient, database: string, table: string): Promise<number> => {
    const [row] = await select<{
        total: string
    }>(client.pool(database), `SELECT count(*) AS total FROM ${qualify(await resolveTable(client, database, table))}`)

    return Number(row.total)
}

export const createStates = (client: PgClient): StateDriver => ({
    list: () => listStates(client),
    databaseSize: async (database) => {
        const [row] = await select<{
            size: string | null
        }>(maintenance(client), 'SELECT pg_database_size(oid) AS size FROM pg_database WHERE datname = $1',
            [database])

        return Number(row?.size ?? 0)
    },
    save: async (request, task) => {
        const storage = storageDatabaseFor(request.id)
        task.journal('copying', {
            storageDatabase: storage,
        })
        task.progress('copying', null, 0, 1)
        const tables = await signatures(client, request.database)
        assertNotCancelled(task)
        await assertNoSessions(client, [request.database], 'Saving a state')
        await copyDatabase(client, request.database, storage, 'Saving a state')
        await writeMeta(client, storage, {
            version: 1,
            id: request.id,
            name: request.name,
            note: request.note,
            kind: request.kind,
            sourceDatabase: request.database,
            createdAt: new Date().toISOString(),
            complete: true,
            tables,
        })
        task.progress('copying', null, 1, 1)
    },
    undoSave: async (storage) => {
        const meta = await readMeta(client, storage)

        if (meta === null || ! meta.complete) {
            await dropStorage(client, storage)
        }
    },
    restore: async (request, task) => {
        const saved = request.snapshot
        const auto = storageDatabaseFor(request.autoId)

        if (! saved.complete || await readMeta(client, saved.storageDatabase) === null) {
            throw new SnapshotError(`Saved state ${saved.name} is incomplete and cannot be restored`)
        }

        task.progress('saving the current state', null, 0, 2)
        const tables = await signatures(client, request.database)
        const properties = await readProperties(client, request.database)
        assertNotCancelled(task)
        await assertNoSessions(client, [request.database, saved.storageDatabase], 'Restoring a state')
        const detail: RestoreDetail = {
            autoDatabase: auto,
            moved: false,
            created: false,
        }
        task.journal('moving-current', {
            ...detail,
        })

        try {
            await maintenance(client).query(`ALTER DATABASE ${quote(request.database)} RENAME TO ${quote(auto)}`)
        } catch (error) {
            if (isBusyDatabaseError(error)) {
                throw new ConflictError(busyMessage(request.database, 'Restoring a state'))
            }

            throw error
        }

        detail.moved = true
        task.journal('creating-copy', {
            ...detail,
        })
        task.progress('copying the saved state', null, 1, 2)
        await copyDatabase(client, saved.storageDatabase, request.database, 'Restoring a state')
        detail.created = true
        task.journal('saving-auto', {
            ...detail,
        })
        await applyProperties(client, request.database, properties)
        await writeMeta(client, auto, {
            version: 1,
            id: request.autoId,
            name: request.autoName,
            note: '',
            kind: request.autoKind,
            sourceDatabase: request.database,
            createdAt: new Date().toISOString(),
            complete: true,
            tables,
        })
        task.journal('done', {
            ...detail,
        })
        task.progress('done', null, 2, 2)
    },
    undoRestore: async (database, detail) => {
        const restore = detail as RestoreDetail

        if (restore.created) {
            await dropStorage(client, database)
        }

        if (restore.moved && ! await databaseExists(client, database)) {
            await maintenance(client).query(`ALTER DATABASE ${quote(restore.autoDatabase)} RENAME TO `
                + quote(database))
        }
    },
    drop: async (snapshot) => {
        await dropStorage(client, snapshot.storageDatabase)
    },
    compare: async (snapshot, against): Promise<TableComparison[]> => {
        const saved = snapshot as State
        const other = against === null ? saved.sourceDatabase : against.storageDatabase
        const current = against === null ? await signatures(client, other) : (against as State).tables
        const names = [...new Set([...saved.tables, ...current].map((table) => table.name))].sort()
        const result: TableComparison[] = []

        try {
            for (const name of names) {
                const before = saved.tables.find((table) => table.name === name)
                const now = current.find((table) => table.name === name)
                result.push({
                    table: name,
                    savedRows: before === undefined ? null : await countRows(client, saved.storageDatabase, name),
                    currentRows: now === undefined ? null : await countRows(client, other, name),
                    schemaChanged: before === undefined || now === undefined || before.signature !== now.signature,
                })
            }
        } finally {
            await client.release(saved.storageDatabase)

            if (against !== null) {
                await client.release(other)
            }
        }

        return result
    },
    sessions: (database) => otherSessions(client, database),
    duplicate: async (source, target, rules, task) => {
        await assertNewName(client, target)
        task.progress('copying', null, 0, 1)
        await assertNoSessions(client, [source], 'Duplicating a database')
        await copyDatabase(client, source, target, 'Duplicating a database')
        task.journal('copied', {
            targetDatabase: target,
        })

        if (rules !== null && rules.length > 0) {
            await applyRules(client, target, rules as ColumnRule[], await listColumns(client, source), newSalt(),
                (table, done, total) => task.progress('anonymizing', table, done, total))
        }

        task.journal('done', {
            targetDatabase: target,
        })
        task.progress('copying', null, 1, 1)
    },
    undoDuplicate: async (target) => {
        await dropStorage(client, target)
    },
    rename: async (source, target) => {
        await assertNewName(client, target)

        if (! await databaseExists(client, source)) {
            throw new NotFoundError(`Database ${source} does not exist`)
        }

        await assertNoSessions(client, [source], 'Renaming a database')

        try {
            await maintenance(client).query(`ALTER DATABASE ${quote(source)} RENAME TO ${quote(target)}`)
        } catch (error) {
            if (isBusyDatabaseError(error)) {
                throw new ConflictError(busyMessage(source, 'Renaming a database'))
            }

            throw error
        }

        for (const state of await listStates(client)) {
            if (state.sourceDatabase === source) {
                await writeMeta(client, state.storageDatabase, metaOf(state, target))
            }
        }
    },
})
