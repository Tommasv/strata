import { openDatabase } from './sqliteBinding.js'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { emptyLayout, renameInLayout, type SidebarLayout } from './sidebar.js'

export type HistoryEntry = {
    id: number
    connectionId: string
    database: string
    sql: string
    createdAt: string
    durationMs: number
    rowCount: number | null
    error: string | null
    favorite: boolean
}

export type SessionRecord = {
    userName: string
    createdAt: string
    lastSeenAt: string
}

export type OperationState = 'running' | 'done' | 'failed' | 'rolled-back' | 'interrupted'

export type Operation = {
    id: string
    connectionId: string
    kind: 'save' | 'restore' | 'duplicate' | 'anonymize'
    database: string
    snapshotId: string | null
    state: OperationState
    step: string
    detail: Record<string, unknown>
    error: string | null
    createdAt: string
    updatedAt: string
}

type HistoryRow = {
    id: number
    connection_id: string
    database_name: string
    sql: string
    created_at: string
    duration_ms: number
    row_count: number | null
    error: string | null
    favorite: number
}

type DataRow = {
    data: string
}

type OperationRow = {
    id: string
    connection_id: string
    kind: Operation['kind']
    database_name: string
    snapshot_id: string | null
    state: OperationState
    step: string
    detail: string
    error: string | null
    created_at: string
    updated_at: string
}

const schema = `
    CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        sql TEXT NOT NULL,
        created_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        row_count INTEGER,
        error TEXT,
        favorite INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS history_lookup ON history (connection_id, database_name, id);
    CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        database_name TEXT NOT NULL,
        snapshot_id TEXT,
        state TEXT NOT NULL,
        step TEXT NOT NULL,
        detail TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sidebar_layouts (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner, connection_id)
    );
    CREATE TABLE IF NOT EXISTS branches (
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        branch TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, database_name)
    );
    CREATE TABLE IF NOT EXISTS query_baselines (
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        data TEXT NOT NULL,
        report TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, database_name)
    );
`

const mapHistory = (row: HistoryRow): HistoryEntry => ({
    id: row.id,
    connectionId: row.connection_id,
    database: row.database_name,
    sql: row.sql,
    createdAt: row.created_at,
    durationMs: row.duration_ms,
    rowCount: row.row_count,
    error: row.error,
    favorite: row.favorite === 1,
})

const mapOperation = (row: OperationRow): Operation => ({
    id: row.id,
    connectionId: row.connection_id,
    kind: row.kind,
    database: row.database_name,
    snapshotId: row.snapshot_id,
    state: row.state,
    step: row.step,
    detail: JSON.parse(row.detail) as Record<string, unknown>,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
})

export const createStore = (path: string) => {
    if (path !== ':memory:') {
        mkdirSync(dirname(path), {
            recursive: true,
        })
    }

    const db = openDatabase(path)
    db.pragma('journal_mode = WAL')
    db.exec(schema)
    const now = () => new Date().toISOString()

    return {
        close: () => db.close(),
        addHistory: (entry: Omit<HistoryEntry, 'id' | 'createdAt' | 'favorite'>): number => Number(db.prepare(`
            INSERT INTO history (connection_id, database_name, sql, created_at, duration_ms, row_count, error)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            entry.connectionId,
            entry.database,
            entry.sql,
            now(),
            entry.durationMs,
            entry.rowCount,
            entry.error,
        ).lastInsertRowid),
        listHistory: (connectionId: string, database: string, search: string, favorites: boolean): HistoryEntry[] =>
            (db.prepare(`
                SELECT * FROM history
                WHERE connection_id = ? AND database_name = ? AND sql LIKE ? ESCAPE '\\' AND favorite >= ?
                ORDER BY id DESC LIMIT 200
            `).all(
                connectionId,
                database,
                `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`,
                favorites ? 1 : 0,
            ) as HistoryRow[]).map(mapHistory),
        setFavorite: (connectionId: string, id: number, favorite: boolean): void => {
            db.prepare('UPDATE history SET favorite = ? WHERE id = ? AND connection_id = ?')
                .run(favorite ? 1 : 0, id, connectionId)
        },
        createSession: (hash: string, userName: string): void => {
            db.prepare('INSERT INTO sessions (token_hash, user_name, created_at, last_seen_at) VALUES (?, ?, ?, ?)')
                .run(hash, userName, now(), now())
        },
        findSession: (hash: string): SessionRecord | null => {
            const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash) as {
                user_name: string
                created_at: string
                last_seen_at: string
            } | undefined

            return row === undefined ? null : {
                userName: row.user_name,
                createdAt: row.created_at,
                lastSeenAt: row.last_seen_at,
            }
        },
        touchSession: (hash: string): void => {
            db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now(), hash)
        },
        deleteSession: (hash: string): void => {
            db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash)
        },
        deleteStaleSessions: (seenBefore: string, createdBefore: string): void => {
            db.prepare('DELETE FROM sessions WHERE last_seen_at < ? OR created_at < ?').run(seenBefore, createdBefore)
        },
        startOperation: (operation: Pick<Operation, 'id' | 'connectionId' | 'kind' | 'database' | 'snapshotId'>):
            void => {
            db.prepare(`
                INSERT INTO operations (id, connection_id, kind, database_name, snapshot_id, state, step, detail,
                    created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'running', 'started', '{}', ?, ?)
            `).run(
                operation.id,
                operation.connectionId,
                operation.kind,
                operation.database,
                operation.snapshotId,
                now(),
                now(),
            )
        },
        updateOperation: (
            id: string,
            changes: Partial<Pick<Operation, 'state' | 'step' | 'detail' | 'error'>>,
        ): void => {
            const current = db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as OperationRow
            db.prepare(`
                UPDATE operations SET state = ?, step = ?, detail = ?, error = ?, updated_at = ? WHERE id = ?
            `).run(
                changes.state ?? current.state,
                changes.step ?? current.step,
                changes.detail === undefined ? current.detail : JSON.stringify(changes.detail),
                changes.error === undefined ? current.error : changes.error,
                now(),
                id,
            )
        },
        getOperation: (id: string): Operation | null => {
            const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as OperationRow | undefined

            return row === undefined ? null : mapOperation(row)
        },
        listOperations: (connectionId: string, database: string): Operation[] => (db.prepare(`
            SELECT * FROM operations WHERE connection_id = ? AND database_name = ? ORDER BY created_at DESC LIMIT 50
        `).all(connectionId, database) as OperationRow[]).map(mapOperation),
        markInterrupted: (): number => db.prepare(`
            UPDATE operations SET state = 'interrupted', updated_at = ? WHERE state = 'running'
        `).run(now()).changes,
        readSetting: (key: string): unknown => {
            const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as {
                value: string
            } | undefined

            return row === undefined ? null : JSON.parse(row.value)
        },
        writeSetting: (key: string, value: unknown): void => {
            db.prepare(`
                INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(key, JSON.stringify(value), now())
        },
        readBranch: (connectionId: string, database: string): string | null => {
            const row = db.prepare('SELECT branch FROM branches WHERE connection_id = ? AND database_name = ?')
                .get(connectionId, database) as {
                    branch: string
                } | undefined

            return row === undefined ? null : row.branch
        },
        writeBranch: (connectionId: string, database: string, branch: string): void => {
            db.prepare(`
                INSERT INTO branches (connection_id, database_name, branch, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (connection_id, database_name) DO UPDATE SET
                    branch = excluded.branch, updated_at = excluded.updated_at
            `).run(connectionId, database, branch, now())
        },
        readQueryBaseline: (connectionId: string, database: string): {
            data: unknown
            report: unknown
        } | null => {
            const row = db.prepare(`
                SELECT data, report FROM query_baselines WHERE connection_id = ? AND database_name = ?
            `).get(connectionId, database) as {
                data: string
                report: string | null
            } | undefined

            return row === undefined ? null : {
                data: JSON.parse(row.data) as unknown,
                report: row.report === null ? null : JSON.parse(row.report) as unknown,
            }
        },
        writeQueryBaseline: (connectionId: string, database: string, data: unknown): void => {
            db.prepare(`
                INSERT INTO query_baselines (connection_id, database_name, data, report, created_at)
                VALUES (?, ?, ?, NULL, ?)
                ON CONFLICT (connection_id, database_name) DO UPDATE SET
                    data = excluded.data, report = NULL, created_at = excluded.created_at
            `).run(connectionId, database, JSON.stringify(data), now())
        },
        writeQueryReport: (connectionId: string, database: string, report: unknown): void => {
            db.prepare('UPDATE query_baselines SET report = ? WHERE connection_id = ? AND database_name = ?')
                .run(JSON.stringify(report), connectionId, database)
        },
        listConnections: (): unknown[] => {
            const rows = db.prepare('SELECT data FROM connections ORDER BY created_at, id').all() as Array<{
                data: string
            }>

            return rows.map((row) => JSON.parse(row.data) as unknown)
        },
        saveConnection: (id: string, data: unknown): void => {
            db.prepare(`
                INSERT INTO connections (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
            `).run(id, JSON.stringify(data), now(), now())
        },
        deleteConnection: (id: string): void => {
            db.prepare('DELETE FROM connections WHERE id = ?').run(id)
            db.prepare('DELETE FROM sidebar_layouts WHERE connection_id = ?').run(id)
            db.prepare('DELETE FROM branches WHERE connection_id = ?').run(id)
            db.prepare('DELETE FROM query_baselines WHERE connection_id = ?').run(id)
        },
        readSidebar: (owner: string, connectionId: string): SidebarLayout => {
            const query = db.prepare('SELECT data FROM sidebar_layouts WHERE owner = ? AND connection_id = ?')
            const row = query.get(owner, connectionId) as DataRow | undefined

            return row === undefined ? emptyLayout() : {
                ...emptyLayout(),
                ...JSON.parse(row.data) as Partial<SidebarLayout>,
            }
        },
        writeSidebar: (owner: string, connectionId: string, layout: SidebarLayout): void => {
            db.prepare(`
                INSERT INTO sidebar_layouts (owner, connection_id, data, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (owner, connection_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
            `).run(owner, connectionId, JSON.stringify(layout), now())
        },
        renameInSidebars: (connectionId: string, from: string, to: string | null): void => {
            const rows = db.prepare('SELECT owner, data FROM sidebar_layouts WHERE connection_id = ?')
                .all(connectionId) as Array<DataRow & {
                    owner: string
                }>
            const update = db.prepare(`
                UPDATE sidebar_layouts SET data = ?, updated_at = ? WHERE owner = ? AND connection_id = ?
            `)

            db.transaction(() => {
                for (const row of rows) {
                    const layout = renameInLayout({
                        ...emptyLayout(),
                        ...JSON.parse(row.data) as Partial<SidebarLayout>,
                    }, from, to)
                    update.run(JSON.stringify(layout), now(), row.owner, connectionId)
                }
            })()
        },
    }
}

export type Store = ReturnType<typeof createStore>
