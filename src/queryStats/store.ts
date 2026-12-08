import type Database from 'better-sqlite3'

export type CollectedDatabase = {
    connectionId: string
    database: string
    thresholdMs: number
    enabledAt: string
}

export type ServerState = {
    source: 'performance_schema' | 'slow-log'
    previous: Record<string, unknown> | null
    cursor: string | null
    lastHarvestAt: string | null
    error: string | null
    overflowAt?: string | null
}

export type PatternRow = {
    hash: string
    pattern: string
    sample: string
    sampleMs: number
    keys: string[] | null
}

export type StatsDelta = {
    database: string
    hash: string
    pattern: string
    sample: string
    bucket: string
    calls: number
    totalMs: number
    maxMs: number
    rowsExamined: number | null
    rowsSent: number | null
    seenAt: string
}

export type StatsGroup = {
    hash: string
    pattern: string
    sample: string
    calls: number
    totalMs: number
    maxMs: number
    rowsExamined: number | null
    rowsSent: number | null
    firstSeen: string
    lastSeen: string
    keys: string[] | null
}

export type Marker = {
    id: number
    at: string
    label: string
}

const schema = `
    CREATE TABLE IF NOT EXISTS query_collect (
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        threshold_ms REAL NOT NULL,
        enabled_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, database_name)
    );
    CREATE TABLE IF NOT EXISTS query_collect_server (
        connection_id TEXT NOT NULL PRIMARY KEY,
        data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS query_patterns (
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        hash TEXT NOT NULL,
        pattern TEXT NOT NULL,
        sample TEXT NOT NULL,
        sample_ms REAL NOT NULL,
        keys_used TEXT,
        explained_at TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (connection_id, database_name, hash)
    );
    CREATE TABLE IF NOT EXISTS query_stats (
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        hash TEXT NOT NULL,
        bucket TEXT NOT NULL,
        calls INTEGER NOT NULL,
        total_ms REAL NOT NULL,
        max_ms REAL NOT NULL,
        rows_examined INTEGER,
        rows_sent INTEGER,
        PRIMARY KEY (connection_id, database_name, hash, bucket)
    );
    CREATE INDEX IF NOT EXISTS query_stats_bucket ON query_stats (connection_id, database_name, bucket);
    CREATE TABLE IF NOT EXISTS query_markers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        at TEXT NOT NULL,
        label TEXT NOT NULL
    );
`

export const createQueryStatsStore = (db: Database.Database) => {
    db.exec(schema)

    return {
        collected: (connectionId: string | null = null): CollectedDatabase[] => (db.prepare(`
            SELECT connection_id AS connectionId, database_name AS database, threshold_ms AS thresholdMs,
                enabled_at AS enabledAt
            FROM query_collect WHERE ? IS NULL OR connection_id = ? ORDER BY connection_id, database_name
        `).all(connectionId, connectionId) as CollectedDatabase[]),
        enable: (connectionId: string, database: string, thresholdMs: number): void => {
            db.prepare(`
                INSERT INTO query_collect (connection_id, database_name, threshold_ms, enabled_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (connection_id, database_name) DO UPDATE SET threshold_ms = excluded.threshold_ms
            `).run(connectionId, database, thresholdMs, new Date().toISOString())
        },
        disable: (connectionId: string, database: string): void => {
            db.prepare('DELETE FROM query_collect WHERE connection_id = ? AND database_name = ?')
                .run(connectionId, database)
        },
        serverState: (connectionId: string): ServerState | null => {
            const statement = db.prepare('SELECT data FROM query_collect_server WHERE connection_id = ?')
            const row = statement.get(connectionId) as {
                data: string
            } | undefined

            return row === undefined ? null : JSON.parse(row.data) as ServerState
        },
        saveServerState: (connectionId: string, state: ServerState | null): void => {
            if (state === null) {
                db.prepare('DELETE FROM query_collect_server WHERE connection_id = ?').run(connectionId)

                return
            }

            db.prepare(`
                INSERT INTO query_collect_server (connection_id, data) VALUES (?, ?)
                ON CONFLICT (connection_id) DO UPDATE SET data = excluded.data
            `).run(connectionId, JSON.stringify(state))
        },
        addDeltas: (connectionId: string, deltas: StatsDelta[]): void => {
            const pattern = db.prepare(`
                INSERT INTO query_patterns (connection_id, database_name, hash, pattern, sample, sample_ms, keys_used,
                    first_seen, last_seen)
                VALUES (@connectionId, @database, @hash, @pattern, @sample, @sampleMs, NULL, @seenAt, @seenAt)
                ON CONFLICT (connection_id, database_name, hash) DO UPDATE SET
                    sample = CASE WHEN excluded.sample_ms > sample_ms THEN excluded.sample ELSE sample END,
                    sample_ms = MAX(sample_ms, excluded.sample_ms),
                    last_seen = MAX(last_seen, excluded.last_seen)
            `)
            const stats = db.prepare(`
                INSERT INTO query_stats (connection_id, database_name, hash, bucket, calls, total_ms, max_ms,
                    rows_examined, rows_sent)
                VALUES (@connectionId, @database, @hash, @bucket, @calls, @totalMs, @maxMs, @rowsExamined, @rowsSent)
                ON CONFLICT (connection_id, database_name, hash, bucket) DO UPDATE SET
                    calls = calls + excluded.calls,
                    total_ms = total_ms + excluded.total_ms,
                    max_ms = MAX(max_ms, excluded.max_ms),
                    rows_examined = CASE WHEN excluded.rows_examined IS NULL THEN rows_examined
                        ELSE COALESCE(rows_examined, 0) + excluded.rows_examined END,
                    rows_sent = CASE WHEN excluded.rows_sent IS NULL THEN rows_sent
                        ELSE COALESCE(rows_sent, 0) + excluded.rows_sent END
            `)
            db.transaction(() => {
                for (const delta of deltas) {
                    const values = {
                        connectionId,
                        ...delta,
                        sampleMs: delta.maxMs,
                    }
                    pattern.run(values)
                    stats.run(values)
                }
            })()
        },
        unexplained: (connectionId: string, database: string, limit: number, staleBefore = ''): PatternRow[] => (db
            .prepare(`
                SELECT hash, pattern, sample, sample_ms AS sampleMs FROM query_patterns
                WHERE connection_id = ? AND database_name = ? AND (keys_used IS NULL OR explained_at < ?)
                    AND last_seen >= COALESCE(explained_at, '')
                ORDER BY keys_used IS NOT NULL, last_seen DESC LIMIT ?
            `).all(connectionId, database, staleBefore, limit) as Array<Omit<PatternRow, 'keys'>>).map((row) => ({
            ...row,
            keys: null,
        })),
        setKeys: (connectionId: string, database: string, hash: string, keys: string[]): void => {
            db.prepare(`UPDATE query_patterns SET keys_used = ?, explained_at = ?
                WHERE connection_id = ? AND database_name = ? AND hash = ?`)
                .run(JSON.stringify(keys), new Date().toISOString(), connectionId, database, hash)
        },
        groups: (connectionId: string, database: string, from: string, to: string): StatsGroup[] => (db.prepare(`
            SELECT p.hash, p.pattern, p.sample, SUM(s.calls) AS calls, SUM(s.total_ms) AS totalMs,
                MAX(s.max_ms) AS maxMs, SUM(s.rows_examined) AS rowsExamined, SUM(s.rows_sent) AS rowsSent,
                MIN(s.bucket) AS firstSeen, MAX(s.bucket) AS lastSeen, p.keys_used AS keys
            FROM query_stats s
            JOIN query_patterns p ON p.connection_id = s.connection_id AND p.database_name = s.database_name
                AND p.hash = s.hash
            WHERE s.connection_id = ? AND s.database_name = ? AND s.bucket >= ? AND s.bucket < ?
            GROUP BY p.hash
            ORDER BY totalMs DESC
            LIMIT 500
        `).all(connectionId, database, from, to) as Array<Omit<StatsGroup, 'keys'> & {
            keys: string | null
        }>).map((row) => ({
            ...row,
            keys: row.keys === null ? null : JSON.parse(row.keys) as string[],
        })),
        patternKeys: (connectionId: string, database: string, since: string): Array<{
            pattern: string
            keys: string[]
        }> => (db.prepare(`
            SELECT pattern, keys_used AS keys FROM query_patterns
            WHERE connection_id = ? AND database_name = ? AND keys_used IS NOT NULL AND last_seen >= ?
        `).all(connectionId, database, since) as Array<{
            pattern: string
            keys: string
        }>).map((row) => ({
            pattern: row.pattern,
            keys: JSON.parse(row.keys) as string[],
        })),
        range: (connectionId: string, database: string): {
            first: string | null
            last: string | null
        } => db.prepare(`
            SELECT MIN(bucket) AS first, MAX(bucket) AS last FROM query_stats
            WHERE connection_id = ? AND database_name = ?
        `).get(connectionId, database) as {
            first: string | null
            last: string | null
        },
        markers: (connectionId: string, database: string): Marker[] => db.prepare(`
            SELECT id, at, label FROM query_markers WHERE connection_id = ? AND database_name = ? ORDER BY at DESC
            LIMIT 50
        `).all(connectionId, database) as Marker[],
        addMarker: (connectionId: string, database: string, label: string): Marker => {
            const at = new Date().toISOString()
            const id = Number(db.prepare(`
                INSERT INTO query_markers (connection_id, database_name, at, label) VALUES (?, ?, ?, ?)
            `).run(connectionId, database, at, label).lastInsertRowid)

            return {
                id,
                at,
                label,
            }
        },
        prune: (before: string): void => {
            db.prepare('DELETE FROM query_stats WHERE bucket < ?').run(before)
            db.prepare(`
                DELETE FROM query_patterns WHERE last_seen < ? AND NOT EXISTS (SELECT 1 FROM query_stats s
                    WHERE s.connection_id = query_patterns.connection_id
                    AND s.database_name = query_patterns.database_name AND s.hash = query_patterns.hash)
            `).run(before)
        },
        forget: (connectionId: string, database: string): void => {
            db.prepare('DELETE FROM query_stats WHERE connection_id = ? AND database_name = ?')
                .run(connectionId, database)
            db.prepare('DELETE FROM query_patterns WHERE connection_id = ? AND database_name = ?')
                .run(connectionId, database)
            db.prepare('DELETE FROM query_markers WHERE connection_id = ? AND database_name = ?')
                .run(connectionId, database)
        },
    }
}

export type QueryStatsStore = ReturnType<typeof createQueryStatsStore>
