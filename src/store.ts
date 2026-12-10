import { openDatabase } from './sqliteBinding.js'
import { createQueryStatsStore } from './queryStats/store.js'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { emptyLayout, renameInLayout, type SidebarLayout } from './sidebar.js'
import type { TableView, TableViewState } from './tableViews.js'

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

export type SessionLevel = 'full' | 'enroll'

export type SessionRecord = {
    userName: string
    createdAt: string
    lastSeenAt: string
    level: SessionLevel
}

export type StoredUser = {
    name: string
    data: unknown
    createdAt: string
}

export type PasskeyRecord = {
    id: string
    userName: string
    rpId: string
    publicKey: string
    counter: number
    transports: string[]
    label: string
    createdAt: string
    lastUsedAt: string | null
}

export type IdentityRecord = {
    provider: string
    subject: string
    userName: string
    email: string | null
    createdAt: string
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
    CREATE TABLE IF NOT EXISTS users (
        name TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_security (
        user_name TEXT PRIMARY KEY,
        data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        user_name TEXT NOT NULL,
        rp_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS identities (
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_name TEXT NOT NULL,
        email TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (provider, subject)
    );
    CREATE TABLE IF NOT EXISTS table_views (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        table_name TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        shared INTEGER NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS table_views_lookup ON table_views (connection_id, database_name, table_name);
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

type TableViewRow = {
    id: number
    name: string
    owner: string
    shared: number
    state: string
    created_at: string
    updated_at: string
}

export type TableViewPlace = {
    connectionId: string
    database: string
    table: string
}

const mapTableView = (row: TableViewRow): TableView => ({
    id: row.id,
    name: row.name,
    owner: row.owner,
    shared: row.shared === 1,
    state: JSON.parse(row.state) as TableViewState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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

    if (! (db.prepare('PRAGMA table_info(sessions)').all() as Array<{
        name: string
    }>).some((column) => column.name === 'level')) {
        db.exec('ALTER TABLE sessions ADD COLUMN level TEXT NOT NULL DEFAULT \'full\'')
    }

    const now = () => new Date().toISOString()
    const mapPasskey = (row: Record<string, unknown>): PasskeyRecord => ({
        id: String(row.id),
        userName: String(row.user_name),
        rpId: String(row.rp_id),
        publicKey: String(row.public_key),
        counter: Number(row.counter),
        transports: JSON.parse(String(row.transports)) as string[],
        label: String(row.label),
        createdAt: String(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : String(row.last_used_at),
    })
    const mapIdentity = (row: Record<string, unknown>): IdentityRecord => ({
        provider: String(row.provider),
        subject: String(row.subject),
        userName: String(row.user_name),
        email: row.email === null ? null : String(row.email),
        createdAt: String(row.created_at),
    })

    return {
        close: () => db.close(),
        queryStats: createQueryStatsStore(db),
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
        createSession: (hash: string, userName: string, level: SessionLevel = 'full'): void => {
            db.prepare(`
                INSERT INTO sessions (token_hash, user_name, created_at, last_seen_at, level) VALUES (?, ?, ?, ?, ?)
            `).run(hash, userName, now(), now(), level)
        },
        findSession: (hash: string): SessionRecord | null => {
            const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash) as {
                user_name: string
                created_at: string
                last_seen_at: string
                level: SessionLevel
            } | undefined

            return row === undefined ? null : {
                userName: row.user_name,
                createdAt: row.created_at,
                lastSeenAt: row.last_seen_at,
                level: row.level,
            }
        },
        setSessionLevel: (hash: string, level: SessionLevel): void => {
            db.prepare('UPDATE sessions SET level = ? WHERE token_hash = ?').run(level, hash)
        },
        deleteUserSessions: (userName: string, exceptHash: string | null = null): void => {
            db.prepare('DELETE FROM sessions WHERE user_name = ? AND token_hash IS NOT ?').run(userName, exceptHash)
        },
        listUsers: (): StoredUser[] => (db.prepare('SELECT name, data, created_at FROM users ORDER BY name').all() as
            Array<{
                name: string
                data: string
                created_at: string
            }>).map((row) => ({
            name: row.name,
            data: JSON.parse(row.data) as unknown,
            createdAt: row.created_at,
        })),
        writeUser: (name: string, data: unknown): void => {
            db.prepare(`
                INSERT INTO users (name, data, created_at, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (name) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
            `).run(name, JSON.stringify(data), now(), now())
        },
        deleteUser: (name: string): void => {
            db.transaction(() => {
                for (const table of ['users', 'user_security', 'passkeys', 'identities', 'sessions']) {
                    const column = table === 'users' ? 'name' : 'user_name'
                    db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(name)
                }
            })()
        },
        readSecurity: (userName: string): unknown => {
            const row = db.prepare('SELECT data FROM user_security WHERE user_name = ?').get(userName) as DataRow
                | undefined

            return row === undefined ? null : JSON.parse(row.data) as unknown
        },
        writeSecurity: (userName: string, data: unknown): void => {
            db.prepare(`
                INSERT INTO user_security (user_name, data) VALUES (?, ?)
                ON CONFLICT (user_name) DO UPDATE SET data = excluded.data
            `).run(userName, JSON.stringify(data))
        },
        listPasskeys: (userName: string): PasskeyRecord[] => (db.prepare(`
            SELECT * FROM passkeys WHERE user_name = ? ORDER BY created_at
        `).all(userName) as Array<Record<string, unknown>>).map(mapPasskey),
        findPasskey: (id: string): PasskeyRecord | null => {
            const row = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as Record<string, unknown>
                | undefined

            return row === undefined ? null : mapPasskey(row)
        },
        addPasskey: (passkey: Omit<PasskeyRecord, 'createdAt' | 'lastUsedAt'>): void => {
            db.prepare(`
                INSERT INTO passkeys (id, user_name, rp_id, public_key, counter, transports, label, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(passkey.id, passkey.userName, passkey.rpId, passkey.publicKey, passkey.counter,
                JSON.stringify(passkey.transports), passkey.label, now())
        },
        usePasskey: (id: string, counter: number): void => {
            db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(counter, now(), id)
        },
        deletePasskey: (userName: string, id: string): boolean => db.prepare(`
            DELETE FROM passkeys WHERE user_name = ? AND id = ?
        `).run(userName, id).changes > 0,
        deletePasskeys: (userName: string): void => {
            db.prepare('DELETE FROM passkeys WHERE user_name = ?').run(userName)
        },
        findIdentity: (provider: string, subject: string): IdentityRecord | null => {
            const row = db.prepare('SELECT * FROM identities WHERE provider = ? AND subject = ?')
                .get(provider, subject) as Record<string, unknown> | undefined

            return row === undefined ? null : mapIdentity(row)
        },
        listIdentities: (userName: string): IdentityRecord[] => (db.prepare(`
            SELECT * FROM identities WHERE user_name = ? ORDER BY provider
        `).all(userName) as Array<Record<string, unknown>>).map(mapIdentity),
        addIdentity: (identity: Omit<IdentityRecord, 'createdAt'>): void => {
            db.prepare(`
                INSERT INTO identities (provider, subject, user_name, email, created_at) VALUES (?, ?, ?, ?, ?)
            `).run(identity.provider, identity.subject, identity.userName, identity.email, now())
        },
        deleteIdentity: (userName: string, provider: string, subject: string): boolean => db.prepare(`
            DELETE FROM identities WHERE user_name = ? AND provider = ? AND subject = ?
        `).run(userName, provider, subject).changes > 0,
        deleteProviderIdentities: (provider: string): void => {
            db.prepare('DELETE FROM identities WHERE provider = ?').run(provider)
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
        tableViews: (place: TableViewPlace, owner: string): TableView[] => (db.prepare(`
            SELECT * FROM table_views
            WHERE connection_id = ? AND database_name = ? AND table_name = ? AND (owner = ? OR shared = 1)
            ORDER BY name COLLATE NOCASE, id
        `).all(place.connectionId, place.database, place.table, owner) as TableViewRow[]).map(mapTableView),
        tableView: (place: TableViewPlace, id: number): TableView | null => {
            const row = db.prepare(`
                SELECT * FROM table_views WHERE id = ? AND connection_id = ? AND database_name = ? AND table_name = ?
            `).get(id, place.connectionId, place.database, place.table) as TableViewRow | undefined

            return row === undefined ? null : mapTableView(row)
        },
        hasTableViewNamed: (place: TableViewPlace, owner: string, name: string, except: number | null): boolean =>
            db.prepare(`
                SELECT 1 FROM table_views WHERE connection_id = ? AND database_name = ? AND table_name = ? AND owner = ?
                    AND name = ? COLLATE NOCASE AND id IS NOT ?
            `).get(place.connectionId, place.database, place.table, owner, name, except) !== undefined,
        addTableView: (place: TableViewPlace, view: Pick<TableView, 'name' | 'owner' | 'shared' | 'state'>): number => {
            const at = now()

            return Number(db.prepare(`
                INSERT INTO table_views (
                    connection_id, database_name, table_name, owner, name, shared, state, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(place.connectionId, place.database, place.table, view.owner, view.name, view.shared ? 1 : 0,
                JSON.stringify(view.state), at, at).lastInsertRowid)
        },
        updateTableView: (id: number, view: Pick<TableView, 'name' | 'shared' | 'state'>): void => {
            db.prepare('UPDATE table_views SET name = ?, shared = ?, state = ?, updated_at = ? WHERE id = ?')
                .run(view.name, view.shared ? 1 : 0, JSON.stringify(view.state), now(), id)
        },
        deleteTableView: (id: number): void => {
            db.prepare('DELETE FROM table_views WHERE id = ?').run(id)
        },
        renameInTableViews: (connectionId: string, from: string, to: string | null): void => {
            if (to === null) {
                db.prepare('DELETE FROM table_views WHERE connection_id = ? AND database_name = ?')
                    .run(connectionId, from)

                return
            }

            db.prepare('UPDATE table_views SET database_name = ? WHERE connection_id = ? AND database_name = ?')
                .run(to, connectionId, from)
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
