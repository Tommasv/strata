import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { openDatabase } from '../../sqliteBinding.js'
import { isSnapshotDatabase } from '../../access.js'
import type { ConnectionConfig } from '../../config.js'
import { InvalidRequestError, NotFoundError } from '../errors.js'

export type Connection = Database.Database

export type SqliteClient = {
    config: ConnectionConfig
    directory: string
    statesDirectory: string
    files: () => Map<string, string>
    fileOf: (database: string) => string
    open: (database: string) => Connection
    read: (database: string) => Connection
    release: (database: string) => void
    close: () => void
}

export const extensions = ['.sqlite', '.sqlite3', '.db', '.db3']

export const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/

const sidecars = ['-wal', '-shm', '-journal']

export const removeFile = (path: string): void => {
    for (const suffix of ['', ...sidecars]) {
        rmSync(`${path}${suffix}`, {
            force: true,
        })
    }
}

export const fileSize = (path: string): number => ['', '-wal'].reduce((total, suffix) => total
    + (existsSync(`${path}${suffix}`) ? statSync(`${path}${suffix}`).size : 0), 0)

export const createSqliteClient = (config: ConnectionConfig, dataDir: string): SqliteClient => {
    const directory = config.path
    const statesDirectory = join(dataDir, 'sqlite-states', config.id)
    const writers = new Map<string, Connection>()
    const readers = new Map<string, Connection>()

    const files = (): Map<string, string> => {
        const result = new Map<string, string>()

        if (! existsSync(directory)) {
            return result
        }

        for (const entry of readdirSync(directory, {
            withFileTypes: true,
        }).sort((a, b) => a.name.localeCompare(b.name))) {
            const extension = extensions.find((item) => entry.name.toLowerCase().endsWith(item))

            if (entry.isFile() && extension !== undefined) {
                const name = entry.name.slice(0, -extension.length)

                if (namePattern.test(name) && ! isSnapshotDatabase(name) && ! result.has(name)) {
                    result.set(name, join(directory, entry.name))
                }
            }
        }

        return result
    }

    const fileOf = (database: string): string => {
        if (isSnapshotDatabase(database)) {
            if (! namePattern.test(database)) {
                throw new InvalidRequestError(`Invalid database name ${database}`)
            }

            return join(statesDirectory, `${database}.sqlite`)
        }

        const path = files().get(database)

        if (path === undefined) {
            throw new NotFoundError(`Database ${database} does not exist`)
        }

        return path
    }

    const connect = (database: string, readonly: boolean): Connection => {
        const cache = readonly ? readers : writers
        const cached = cache.get(database)

        if (cached !== undefined && cached.open) {
            return cached
        }

        const path = fileOf(database)

        if (! existsSync(path)) {
            throw new NotFoundError(`Database ${database} does not exist`)
        }

        const connection = openDatabase(path, {
            readonly,
            fileMustExist: true,
        })
        connection.pragma('busy_timeout = 5000')

        if (! readonly) {
            connection.pragma('foreign_keys = ON')
        }

        cache.set(database, connection)

        return connection
    }

    const release = (database: string): void => {
        for (const cache of [writers, readers]) {
            cache.get(database)?.close()
            cache.delete(database)
        }
    }

    mkdirSync(statesDirectory, {
        recursive: true,
    })

    return {
        config,
        directory,
        statesDirectory,
        files,
        fileOf,
        open: (database) => connect(database, false),
        read: (database) => connect(database, true),
        release,
        close: () => {
            for (const name of new Set([...writers.keys(), ...readers.keys()])) {
                release(name)
            }
        },
    }
}

export const bindable = (value: unknown): unknown => {
    if (typeof value === 'boolean') {
        return value ? 1 : 0
    }

    if (value === undefined) {
        return null
    }

    if (value !== null && typeof value === 'object' && ! Buffer.isBuffer(value)) {
        return JSON.stringify(value)
    }

    return value
}

export const all = <T = Record<string, unknown>>(connection: Connection, sql: string, values: unknown[] = []): T[] =>
    connection.prepare(sql).all(...values.map(bindable)) as T[]

export const inTransaction = <T>(connection: Connection, work: () => T): T => connection.transaction(work)()
