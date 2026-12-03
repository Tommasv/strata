import { runRules } from '../../advisor/rules.js'
import { analyzeShape, emptyShape } from '../../advisor/shape.js'
import type { AdvisorReport, AnalyzeSummary, ExplainRow, TableStats } from '../../advisor/types.js'
import { firstKeyword } from '../../sql.js'
import type { AdviseRequest } from '../engine.js'
import { InvalidRequestError } from '../errors.js'
import { all, type SqliteClient } from './client.js'
import { describeTable, listColumns, listForeignKeys, listTables } from './introspect.js'
import { splitSqliteStatements, stripSqliteComments } from './sql.js'

type PlanRow = {
    id: number
    parent: number
    detail: string
}

const explainable = new Set(['SELECT', 'WITH', 'UPDATE', 'DELETE'])

const accessPattern = new RegExp('^(SCAN|SEARCH) (\\S+)(?: AS (\\S+))?'
    + '(?: USING (?:(COVERING) )?INDEX (\\S+)| USING (INTEGER PRIMARY KEY|ROWID))?')

const emptyRow = (detail: string): ExplainRow => ({
    id: null,
    selectType: 'SIMPLE',
    table: null,
    type: null,
    possibleKeys: null,
    key: null,
    keyLength: null,
    ref: null,
    rows: null,
    filtered: null,
    extra: detail,
    actualRows: null,
    actualFiltered: null,
    access: null,
    sorts: false,
    temporary: false,
    rescans: false,
    dependent: false,
})

const mapPlan = (rows: PlanRow[], counts: Map<string, number>): ExplainRow[] => {
    const result: ExplainRow[] = []
    let dependent = false

    for (const row of rows) {
        const match = accessPattern.exec(row.detail)

        if (/^CORRELATED /.test(row.detail)) {
            dependent = true
        }

        if (match === null) {
            const last = result.at(-1)

            if (/^USE TEMP B-TREE FOR (RIGHT PART OF )?ORDER BY/.test(row.detail) && last !== undefined) {
                last.sorts = true
                continue
            }

            if (/^USE TEMP B-TREE FOR (GROUP BY|DISTINCT)/.test(row.detail) && last !== undefined) {
                last.temporary = true
                continue
            }

            result.push({
                ...emptyRow(row.detail),
                id: row.id,
                dependent,
            })
            continue
        }

        const [, operation, table, alias, , index, rowid] = match
        const key = index ?? (rowid === undefined ? null : 'PRIMARY')
        const access = operation === 'SEARCH' ? 'lookup' : key === null ? 'table-scan' : 'index-scan'
        result.push({
            ...emptyRow(row.detail),
            id: row.id,
            table: alias ?? table,
            type: operation,
            key,
            rows: access === 'lookup' ? 1 : counts.get(table) ?? null,
            access,
            dependent,
        })
    }

    return result
}

export const advise = (
    client: SqliteClient,
    request: AdviseRequest,
    fullScanThreshold: number,
): AdvisorReport => {
    const statements = splitSqliteStatements(request.sql)

    if (statements.length !== 1) {
        throw new InvalidRequestError('The advisor analyses exactly one statement')
    }

    const sql = statements[0]
    const keyword = firstKeyword(stripSqliteComments(sql))

    if (! explainable.has(keyword)) {
        throw new InvalidRequestError(`${keyword || 'This statement'} cannot be explained; use SELECT, UPDATE or `
            + 'DELETE')
    }

    const connection = client.read(request.database)
    const tables = listTables(client, request.database)
    const columns = listColumns(client, request.database)
    const counts = new Map(tables.map((table) => [table.name, table.estimatedRows]))
    const resolve = (column: string): string | null => {
        const owners = tables.filter((table) => (columns.get(table.name) ?? []).some((item) => item.name === column))

        return owners.length === 1 ? owners[0].name : null
    }

    const parsed = analyzeShape(sql, resolve, 'sqlite')
    const shape = parsed ?? emptyShape()
    const explain = mapPlan(all<PlanRow>(connection, `EXPLAIN QUERY PLAN ${sql}`), counts)
    const measure = request.analyze && (keyword === 'SELECT' || keyword === 'WITH')
    let analyze: AnalyzeSummary | null = null

    if (measure) {
        const started = performance.now()
        const resultRows = all(connection, sql).length
        analyze = {
            durationMs: Math.round(performance.now() - started),
            resultRows,
            examinedRows: explain.reduce((total, row) => total + (row.access === 'lookup' ? 0 : row.rows ?? 0), 0),
        }
    }

    const foreignKeys = listForeignKeys(client, request.database)
    const names = new Set([
        ...shape.tables.map((table) => table.name),
        ...explain.map((row) => tables.find((table) => row.extra.includes(` ${table.name}`))?.name)
            .filter((name) => name !== undefined),
    ])
    const changed = shape.type === 'delete' || shape.type === 'update'

    for (const key of foreignKeys) {
        if (names.has(key.table) || (changed && names.has(key.referencedTable))) {
            names.add(key.table)
        }
    }

    const stats = new Map<string, TableStats>(tables.filter((table) => names.has(table.name) && table.type === 'table')
        .map((table) => {
            const structure = describeTable(client, request.database, table.name)

            return [table.name, {
                name: table.name,
                rows: table.estimatedRows,
                columns: structure.columns,
                indexes: structure.indexes,
            }]
        }))

    return {
        explain,
        analyze,
        findings: runRules({
            engine: 'sqlite',
            shape,
            explain,
            analyze,
            tables: stats,
            foreignKeys: foreignKeys.filter((key) => stats.has(key.table)),
            fullScanThreshold,
        }),
        parsed: parsed !== null,
    }
}
