import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { isSnapshotDatabase } from '../../access.js'
import { CancelledError, SnapshotError, storageDatabaseFor } from '../mariadb/snapshots.js'
import type { StateDriver, StateSummary, StateTask, TableComparison } from '../engine.js'
import { DatabaseExistsError, InvalidRequestError, NotFoundError } from '../errors.js'
import { fileSize, namePattern, removeFile, type SqliteClient } from './client.js'
import { countTable, databaseExists, listColumns, listTables } from './introspect.js'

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

type RestoreDetail = {
    autoDatabase: string
    replaced: boolean
}

const metaPath = (client: SqliteClient, storage: string): string => join(client.statesDirectory, `${storage}.json`)

const readMeta = (client: SqliteClient, storage: string): Meta | null => {
    try {
        const meta = JSON.parse(readFileSync(metaPath(client, storage), 'utf8')) as Partial<Meta>

        return meta.version === 1 && typeof meta.id === 'string' ? meta as Meta : null
    } catch {
        return null
    }
}

const writeMeta = (client: SqliteClient, storage: string, meta: Meta): void => {
    writeFileSync(metaPath(client, storage), JSON.stringify(meta, null, 2))
}

const signatures = (client: SqliteClient, database: string): StoredTable[] => {
    const columns = listColumns(client, database)

    return listTables(client, database).filter((table) => table.type === 'table').map((table) => ({
        name: table.name,
        signature: (columns.get(table.name) ?? []).map((column) => [
            column.name,
            column.columnType,
            column.nullable ? 'null' : 'not null',
            column.defaultValue ?? '',
        ].join(' ')).join(', '),
    }))
}

const copyInto = async (client: SqliteClient, source: string, target: string): Promise<void> => {
    const temporary = `${target}.strata-tmp`
    removeFile(temporary)

    try {
        await client.read(source).backup(temporary)
        removeFile(target)
        renameSync(temporary, target)
    } finally {
        removeFile(temporary)
    }
}

const assertNotCancelled = (task: StateTask): void => {
    if (task.isCancelled()) {
        throw new CancelledError()
    }
}

const assertNewName = (client: SqliteClient, name: string): void => {
    if (! namePattern.test(name)) {
        throw new InvalidRequestError('Use 1–63 letters, digits, underscores or dashes for the database name')
    }

    if (isSnapshotDatabase(name)) {
        throw new InvalidRequestError(`${name} is a reserved name`)
    }

    if (databaseExists(client, name)) {
        throw new DatabaseExistsError(`Database ${name} already exists`)
    }
}

const listStates = (client: SqliteClient): State[] => readdirSync(client.statesDirectory)
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
        const storage = file.slice(0, -'.json'.length)
        const meta = readMeta(client, storage)
        const path = join(client.statesDirectory, `${storage}.sqlite`)

        return meta === null || ! existsSync(path)
            ? []
            : [{
                ...meta,
                storageDatabase: storage,
                sizeBytes: fileSize(path),
            }]
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

const saveCopy = async (client: SqliteClient, database: string, meta: Omit<Meta, 'complete' | 'tables'>):
    Promise<void> => {
    const storage = storageDatabaseFor(meta.id)
    const tables = signatures(client, database)
    writeMeta(client, storage, {
        ...meta,
        complete: false,
        tables,
    })
    await copyInto(client, database, client.fileOf(storage))
    writeMeta(client, storage, {
        ...meta,
        complete: true,
        tables,
    })
}

const dropStorage = (client: SqliteClient, storage: string): void => {
    client.release(storage)
    removeFile(client.fileOf(storage))
    rmSync(metaPath(client, storage), {
        force: true,
    })
}

export const createStates = (client: SqliteClient): StateDriver => ({
    list: async () => listStates(client),
    databaseSize: async (database) => fileSize(client.fileOf(database)),
    save: async (request, task) => {
        const storage = storageDatabaseFor(request.id)
        task.journal('copying', {
            storageDatabase: storage,
        })
        task.progress('copying', null, 0, 1)
        assertNotCancelled(task)
        await saveCopy(client, request.database, {
            version: 1,
            id: request.id,
            name: request.name,
            note: request.note,
            kind: request.kind,
            sourceDatabase: request.database,
            createdAt: new Date().toISOString(),
        })
        task.progress('copying', null, 1, 1)
    },
    undoSave: async (storage) => {
        const meta = readMeta(client, storage)

        if (meta === null || ! meta.complete) {
            dropStorage(client, storage)
        }
    },
    restore: async (request, task) => {
        const saved = request.snapshot

        if (! saved.complete || readMeta(client, saved.storageDatabase) === null) {
            throw new SnapshotError(`Saved state ${saved.name} is incomplete and cannot be restored`)
        }

        const detail: RestoreDetail = {
            autoDatabase: storageDatabaseFor(request.autoId),
            replaced: false,
        }
        task.progress('saving the current state', null, 0, 2)
        task.journal('saving-auto', {
            ...detail,
        })
        await saveCopy(client, request.database, {
            version: 1,
            id: request.autoId,
            name: request.autoName,
            note: '',
            kind: request.autoKind,
            sourceDatabase: request.database,
            createdAt: new Date().toISOString(),
        })
        assertNotCancelled(task)
        task.progress('copying the saved state', null, 1, 2)
        detail.replaced = true
        task.journal('replacing', {
            ...detail,
        })
        const target = client.fileOf(request.database)
        client.release(request.database)
        await copyInto(client, saved.storageDatabase, target)
        task.journal('done', {
            ...detail,
        })
        task.progress('done', null, 2, 2)
    },
    undoRestore: async (database, detail) => {
        const restore = detail as RestoreDetail

        if (restore.replaced && existsSync(client.fileOf(restore.autoDatabase))) {
            const target = client.fileOf(database)
            client.release(database)
            await copyInto(client, restore.autoDatabase, target)
        }
    },
    drop: async (snapshot) => {
        dropStorage(client, snapshot.storageDatabase)
    },
    compare: async (snapshot, against): Promise<TableComparison[]> => {
        const saved = snapshot as State
        const other = against === null ? saved.sourceDatabase : against.storageDatabase
        const current = against === null ? signatures(client, other) : (against as State).tables
        const names = [...new Set([...saved.tables, ...current].map((table) => table.name))].sort()

        return names.map((name) => {
            const before = saved.tables.find((table) => table.name === name)
            const now = current.find((table) => table.name === name)

            return {
                table: name,
                savedRows: before === undefined ? null : countTable(client.read(saved.storageDatabase), name),
                currentRows: now === undefined ? null : countTable(client.read(other), name),
                schemaChanged: before === undefined || now === undefined || before.signature !== now.signature,
            }
        })
    },
    sessions: async () => [],
    duplicate: async (source, target, rules, task) => {
        assertNewName(client, target)

        if (rules !== null && rules.length > 0) {
            throw new InvalidRequestError('Anonymized copies are not available for SQLite yet')
        }

        task.progress('copying', null, 0, 1)
        const path = join(client.directory, `${target}${extname(client.fileOf(source))}`)
        task.journal('copied', {
            targetDatabase: target,
        })
        await copyInto(client, source, path)
        task.journal('done', {
            targetDatabase: target,
        })
        task.progress('copying', null, 1, 1)

        return null
    },
    undoDuplicate: async (target) => {
        if (databaseExists(client, target)) {
            const path = client.fileOf(target)
            client.release(target)
            removeFile(path)
        }
    },
    rename: async (source, target) => {
        assertNewName(client, target)

        if (! databaseExists(client, source)) {
            throw new NotFoundError(`Database ${source} does not exist`)
        }

        const path = client.fileOf(source)
        client.release(source)
        const renamed = join(dirname(path), `${target}${basename(path).slice(source.length)}`)
        renameSync(path, renamed)

        for (const suffix of ['-wal', '-shm']) {
            if (existsSync(`${path}${suffix}`)) {
                renameSync(`${path}${suffix}`, `${renamed}${suffix}`)
            }
        }

        for (const state of listStates(client)) {
            const meta = readMeta(client, state.storageDatabase)

            if (meta !== null && meta.sourceDatabase === source) {
                writeMeta(client, state.storageDatabase, {
                    ...meta,
                    sourceDatabase: target,
                })
            }
        }
    },
})
