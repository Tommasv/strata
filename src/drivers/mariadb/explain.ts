import type { PoolConnection } from 'mysql2/promise'
import { analyzeShape, emptyShape } from '../../advisor/shape.js'
import { buildReport } from '../../advisor/rules.js'
import type { Access, AdvisorReport, AnalyzeSummary, ExplainRow, TableStats } from '../../advisor/types.js'
import { AccessError, writeBlockReason } from '../../access.js'
import { codeOf, firstKeyword, isReadStatement, splitStatements } from '../../sql.js'
import { InvalidRequestError } from './browse.js'
import {
    coreOf,
    select,
    useDatabase,
    withConnection,
    withReadOnlyTransaction,
    withTimeout,
    type Client,
} from './client.js'
import { listColumns, listIndexes, listTables } from './introspect.js'

type RawExplain = Record<string, string | number | null>

const numberOrNull = (value: string | number | null | undefined): number | null =>
    value === null || value === undefined || value === '' ? null : Number(value)

const accessOf = (type: string | null): Access | null => {
    if (type === null) {
        return null
    }

    if (type === 'ALL') {
        return 'table-scan'
    }

    return type === 'index' ? 'index-scan' : 'lookup'
}

const mapExplain = (row: RawExplain): ExplainRow => ({
    id: numberOrNull(row.id),
    selectType: String(row.select_type ?? ''),
    table: row.table === null || row.table === undefined ? null : String(row.table),
    type: row.type === null || row.type === undefined ? null : String(row.type),
    possibleKeys: row.possible_keys === null || row.possible_keys === undefined ? null : String(row.possible_keys),
    key: row.key === null || row.key === undefined ? null : String(row.key),
    keyLength: row.key_len === null || row.key_len === undefined ? null : String(row.key_len),
    ref: row.ref === null || row.ref === undefined ? null : String(row.ref),
    rows: numberOrNull(row.rows),
    filtered: numberOrNull(row.filtered),
    extra: String(row.Extra ?? ''),
    actualRows: numberOrNull(row.r_rows),
    actualFiltered: numberOrNull(row.r_filtered),
    access: accessOf(row.type === null || row.type === undefined ? null : String(row.type)),
    sorts: /Using filesort/i.test(String(row.Extra ?? '')),
    temporary: /Using temporary/i.test(String(row.Extra ?? '')),
    rescans: /join buffer/i.test(String(row.Extra ?? '')),
    dependent: /DEPENDENT/i.test(String(row.select_type ?? '')),
})

export const loadTableStats = async (
    client: Client,
    database: string,
    names: Set<string>,
): Promise<Map<string, TableStats>> => {
    const tables = (await listTables(client, database)).filter((table) => names.has(table.name))
    const columns = await listColumns(client, database)
    const indexes = await listIndexes(client, database)

    return new Map(tables.map((table) => [table.name, {
        name: table.name,
        rows: table.estimatedRows,
        columns: columns.get(table.name) ?? [],
        indexes: indexes.get(table.name) ?? [],
    }]))
}

const explainable = new Set(['SELECT', 'WITH', 'UPDATE', 'DELETE', 'INSERT', 'REPLACE'])

export const explainQuery = async (
    connection: PoolConnection,
    sql: string,
): Promise<ExplainRow[]> => (await select<RawExplain>(connection, `EXPLAIN ${sql}`)).map(mapExplain)

export const examinedRowsOf = (node: unknown): number => {
    if (Array.isArray(node)) {
        return node.reduce((sum: number, item) => sum + examinedRowsOf(item), 0)
    }

    if (node === null || typeof node !== 'object') {
        return 0
    }

    const record = node as Record<string, unknown>
    const own = typeof record.table_name === 'string' && typeof record.r_rows === 'number'
        ? record.r_rows * (typeof record.r_loops === 'number' ? record.r_loops : 1)
        : 0

    return own + Object.values(record).reduce((sum: number, value) => sum + examinedRowsOf(value), 0)
}

const measure = async (connection: PoolConnection, sql: string): Promise<AnalyzeSummary> => {
    const started = performance.now()
    let resultRows = 0
    await new Promise<void>((resolve, reject) => {
        coreOf(connection).query(sql)
            .on('result', () => {
                resultRows++
            })
            .on('error', reject)
            .on('end', () => resolve())
    })
    const durationMs = Math.round(performance.now() - started)
    const [analyzed] = await select<{
        ANALYZE: string
    }>(connection, `ANALYZE FORMAT=JSON ${sql}`)

    return {
        durationMs,
        resultRows,
        examinedRows: Math.round(examinedRowsOf(JSON.parse(analyzed.ANALYZE))),
    }
}

export type AdviseRequest = {
    database: string
    sql: string
    analyze: boolean
}

export const advise = async (
    client: Client,
    request: AdviseRequest,
    timeoutSeconds: number,
    fullScanThreshold: number,
): Promise<AdvisorReport> => {
    const statements = splitStatements(request.sql)

    if (statements.length !== 1) {
        throw new InvalidRequestError('The advisor analyses exactly one statement')
    }

    const sql = statements[0]
    const keyword = firstKeyword(codeOf(sql, 'mariadb', {
        backslashEscapes: true,
        identifiers: 'keep',
    }))
    const read = isReadStatement(sql)
    const blockReason = read ? null : writeBlockReason(client.config, request.database)

    if (! explainable.has(keyword)) {
        throw new InvalidRequestError(
            `${keyword || 'This statement'} cannot be explained; use SELECT, UPDATE or DELETE`,
        )
    }

    if (/(^|[\s(,=<>])\?($|[\s),])/.test(sql.replace(/'(?:[^'\\]|\\.)*'/g, '\'\''))) {
        throw new InvalidRequestError('Replace the ? placeholders with sample values first')
    }

    if (blockReason !== null) {
        throw new AccessError(`${blockReason}; the advisor can only explain reads here`)
    }

    const allTables = await listTables(client, request.database)
    const columns = await listColumns(client, request.database)
    const resolve = (column: string): string | null => {
        const owners = allTables.filter((table) => (columns.get(table.name) ?? []).some((item) => item.name === column))

        return owners.length === 1 ? owners[0].name : null
    }

    const parsed = analyzeShape(sql, resolve)
    const shape = parsed ?? emptyShape()

    return withConnection(client, async (connection) => {
        await useDatabase(connection, request.database)
        const work = async () => ({
            explain: await explainQuery(connection, sql),
            analyze: request.analyze && read && (keyword === 'SELECT' || keyword === 'WITH')
                ? await measure(connection, sql)
                : null,
        })
        const { explain, analyze } = await withTimeout(connection, timeoutSeconds,
            () => read ? withReadOnlyTransaction(connection, work) : work())
        const names = new Set([
            ...shape.tables.map((table) => table.name),
            ...explain.map((row) => row.table).filter((name): name is string => name !== null),
        ])
        const tables = await loadTableStats(client, request.database, names)

        return buildReport({
            engine: 'mariadb',
            sql,
            shape,
            explain,
            analyze,
            tables,
            foreignKeys: [],
            fullScanThreshold,
        }, parsed !== null)
    })
}
