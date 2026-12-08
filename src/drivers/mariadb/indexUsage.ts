import type { IndexUse } from '../../migrationCheck/analyze.js'
import { select, type Client } from './client.js'

export type IndexUsage = {
    indexes: Map<string, IndexUse>
    sources: string[]
}

export const usageKey = (table: string, index: string): string => `${table}\u0000${index}`.toLowerCase()

const flag = (value: unknown): boolean => String(value) === '1' || String(value).toUpperCase() === 'ON'

export const readIndexUsage = async (client: Client, database: string): Promise<IndexUsage> => {
    const usage: IndexUsage = {
        indexes: new Map(),
        sources: [],
    }
    const [settings] = await select<{
        performanceSchema: unknown
        userstat: unknown
    }>(client, 'SELECT @@global.performance_schema AS performanceSchema, '
        + 'IF(@@version LIKE \'%MariaDB%\', @@global.userstat, 0) AS userstat')

    if (flag(settings.performanceSchema)) {
        const rows = await select<{
            tableName: string
            indexName: string
            reads: number
        }>(client, `SELECT OBJECT_NAME AS tableName, INDEX_NAME AS indexName, COUNT_READ AS \`reads\`
            FROM performance_schema.table_io_waits_summary_by_index_usage
            WHERE OBJECT_SCHEMA = ? AND INDEX_NAME IS NOT NULL`, [database])

        for (const row of rows) {
            usage.indexes.set(usageKey(row.tableName, row.indexName), {
                reads: Number(row.reads),
                queries: [],
                source: 'performance_schema since the server started',
            })
        }

        usage.sources.push('performance_schema since the server started')
    }

    if (flag(settings.userstat)) {
        const rows = await select<{
            tableName: string
            indexName: string
            reads: number
        }>(client, `SELECT TABLE_NAME AS tableName, INDEX_NAME AS indexName, ROWS_READ AS \`reads\`
            FROM information_schema.INDEX_STATISTICS WHERE TABLE_SCHEMA = ?`, [database])

        for (const row of rows) {
            const key = usageKey(row.tableName, row.indexName)
            const known = usage.indexes.get(key)
            usage.indexes.set(key, {
                reads: Math.max(known?.reads ?? 0, Number(row.reads)),
                queries: [],
                source: known === undefined ? 'user statistics since the server started' : known.source,
            })
        }

        usage.sources.push('user statistics since the server started')
    }

    return usage
}
