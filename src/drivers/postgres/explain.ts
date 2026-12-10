import { buildReport } from '../../advisor/rules.js'
import { analyzeShape, emptyShape } from '../../advisor/shape.js'
import type { Access, AdvisorReport, AnalyzeSummary, ExplainRow, TableStats } from '../../advisor/types.js'
import { codeOf, firstKeyword, isReadStatement } from '../../sql.js'
import type { AdviseRequest, TriedIndex } from '../engine.js'
import { InvalidRequestError, NotFoundError } from '../errors.js'
import { catalogTypes, readOnly, select, withConnection, type PgClient } from './client.js'
import { listColumns, listForeignKeys, listIndexes, listTables, resolveTable } from './introspect.js'
import { planPostgresStatement } from './query.js'
import { displayName, quote, splitPostgresStatements } from './sql.js'

type PlanNode = {
    'Node Type': string
    'Strategy'?: string
    'Parent Relationship'?: string
    'Relation Name'?: string
    'Schema'?: string
    'Alias'?: string
    'Index Name'?: string
    'Index Cond'?: string
    'Recheck Cond'?: string
    'Filter'?: string
    'Join Filter'?: string
    'Hash Cond'?: string
    'Merge Cond'?: string
    'Sort Key'?: string[]
    'Group Key'?: string[]
    'Subplan Name'?: string
    'Plan Rows'?: number
    'Actual Rows'?: number
    'Actual Loops'?: number
    'Rows Removed by Filter'?: number
    'Plans'?: PlanNode[]
}

type Explained = {
    'Plan': PlanNode
    'Execution Time'?: number
}

const explainable = new Set(['SELECT', 'WITH', 'UPDATE', 'DELETE', 'INSERT', 'VALUES', 'TABLE'])

const scans = new Set(['Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan', 'Tid Scan', 'Tid Range Scan',
    'Sample Scan'])

const nodeType = (node: PlanNode): string => {
    if (node['Node Type'] === 'Aggregate' && node.Strategy === 'Hashed') {
        return 'HashAggregate'
    }

    if (node['Node Type'] === 'Aggregate' && node.Strategy === 'Sorted') {
        return 'GroupAggregate'
    }

    return node['Node Type']
}

const accessOf = (node: PlanNode): Access | null => {
    const type = node['Node Type']

    if (type === 'Seq Scan') {
        return 'table-scan'
    }

    if ((type === 'Index Scan' || type === 'Index Only Scan') && node['Index Cond'] === undefined) {
        return 'index-scan'
    }

    return scans.has(type) || type === 'Bitmap Index Scan' ? 'lookup' : null
}

const tableOf = (node: PlanNode): string | null => {
    const relation = node['Relation Name']

    if (relation === undefined) {
        return null
    }

    const alias = node.Alias

    return alias !== undefined && alias !== relation ? alias : displayName(node.Schema ?? 'public', relation)
}

const details = (node: PlanNode, rescans: boolean): string => [
    node['Index Cond'] === undefined ? null : `Index Cond: ${node['Index Cond']}`,
    node['Recheck Cond'] === undefined ? null : `Recheck Cond: ${node['Recheck Cond']}`,
    node['Hash Cond'] === undefined ? null : `Hash Cond: ${node['Hash Cond']}`,
    node['Merge Cond'] === undefined ? null : `Merge Cond: ${node['Merge Cond']}`,
    node['Join Filter'] === undefined ? null : `Join Filter: ${node['Join Filter']}`,
    node.Filter === undefined ? null : `Filter: ${node.Filter}`,
    node['Rows Removed by Filter'] === undefined ? null : `Rows removed by filter: ${node['Rows Removed by Filter']}`,
    node['Sort Key'] === undefined ? null : `Sort Key: ${node['Sort Key'].join(', ')}`,
    node['Group Key'] === undefined ? null : `Group Key: ${node['Group Key'].join(', ')}`,
    node['Subplan Name'] === undefined ? null : node['Subplan Name'],
    rescans ? 'read again for every outer row' : null,
].filter((part) => part !== null).join('; ')

export const flattenPlan = (root: PlanNode, analyzed: boolean): ExplainRow[] => {
    const rows: ExplainRow[] = []

    const visit = (node: PlanNode, parent: PlanNode | null, subplan: string | null) => {
        const relationship = node['Parent Relationship']
        const inner = subplan ?? (relationship === 'SubPlan' || relationship === 'InitPlan' ? relationship : null)
        const rescans = node['Node Type'] === 'Seq Scan' && relationship === 'Inner'
            && parent?.['Node Type'] === 'Nested Loop'
        const loops = node['Actual Loops'] ?? 1
        rows.push({
            id: rows.length + 1,
            selectType: inner ?? 'Plan',
            table: tableOf(node),
            type: nodeType(node),
            possibleKeys: null,
            key: node['Index Name'] ?? null,
            keyLength: null,
            ref: node['Index Cond'] ?? node['Recheck Cond'] ?? null,
            rows: node['Plan Rows'] ?? null,
            filtered: null,
            extra: details(node, rescans),
            actualRows: analyzed && node['Actual Rows'] !== undefined ? Math.round(node['Actual Rows'] * loops) : null,
            actualFiltered: null,
            access: accessOf(node),
            sorts: node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort',
            temporary: nodeType(node) === 'HashAggregate'
                || (node['Node Type'] === 'Sort' && ['GroupAggregate', 'Unique'].includes(parent === null ? ''
                    : nodeType(parent))),
            rescans,
            dependent: inner === 'SubPlan',
        })

        for (const child of node.Plans ?? []) {
            visit(child, node, inner)
        }
    }

    visit(root, null, null)

    return rows
}

const relationsOf = (root: PlanNode): string[] => {
    const names: string[] = []
    const visit = (node: PlanNode) => {
        if (node['Relation Name'] !== undefined) {
            names.push(displayName(node.Schema ?? 'public', node['Relation Name']))
        }

        node.Plans?.forEach(visit)
    }

    visit(root)

    return names
}

const examined = (root: PlanNode): number => {
    let total = 0
    const visit = (node: PlanNode) => {
        if (scans.has(node['Node Type'])) {
            total += ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1)
        }

        node.Plans?.forEach(visit)
    }

    visit(root)

    return Math.round(total)
}

const loadTableStats = async (client: PgClient, database: string, names: Set<string>):
    Promise<Map<string, TableStats>> => {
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

export const advise = async (
    client: PgClient,
    request: AdviseRequest,
    timeoutSeconds: number,
    fullScanThreshold: number,
): Promise<AdvisorReport> => {
    const statements = splitPostgresStatements(request.sql)

    if (statements.length !== 1) {
        throw new InvalidRequestError('The advisor analyses exactly one statement')
    }

    const sql = statements[0]
    const keyword = firstKeyword(codeOf(sql, 'postgres', {
        backslashEscapes: false,
        identifiers: 'keep',
    }))

    if (! explainable.has(keyword)) {
        throw new InvalidRequestError(
            `${keyword || 'This statement'} cannot be explained; use SELECT, UPDATE or DELETE`,
        )
    }

    if (/\$\d/.test(sql.replace(/'(?:[^']|'')*'/g, '\'\''))) {
        throw new InvalidRequestError('Replace the $1 placeholders with sample values first')
    }

    planPostgresStatement(sql, request.database)
    const allTables = await listTables(client, request.database)
    const columns = await listColumns(client, request.database)
    const resolve = (column: string): string | null => {
        const owners = allTables.filter((table) => (columns.get(table.name) ?? []).some((item) => item.name === column))

        return owners.length === 1 ? owners[0].name : null
    }

    const parsed = analyzeShape(sql, resolve, 'postgres')
    const shape = parsed ?? emptyShape()
    const measure = request.analyze && (keyword === 'SELECT' || keyword === 'WITH') && isReadStatement(sql, 'postgres')
    const [result] = await readOnly(client, request.database, timeoutSeconds, (connection) => select<{
        'QUERY PLAN': Explained[] | string
    }>(connection, `EXPLAIN (${measure ? 'ANALYZE, ' : ''}FORMAT JSON) ${sql}`, [], catalogTypes, true))
    const plan = result['QUERY PLAN']
    const [explained] = typeof plan === 'string' ? JSON.parse(plan) as Explained[] : plan
    const explain = flattenPlan(explained.Plan, measure)
    const analyze: AnalyzeSummary | null = measure
        ? {
            durationMs: Math.round(explained['Execution Time'] ?? 0),
            resultRows: Math.round(explained.Plan['Actual Rows'] ?? 0),
            examinedRows: examined(explained.Plan),
        }
        : null
    const foreignKeys = await listForeignKeys(client, request.database)
    const names = new Set([...shape.tables.map((table) => table.name), ...relationsOf(explained.Plan)])
    const changed = shape.type === 'delete' || shape.type === 'update'

    for (const key of foreignKeys) {
        if (names.has(key.table) || (changed && names.has(key.referencedTable))) {
            names.add(key.table)
        }
    }

    const tables = await loadTableStats(client, request.database, names)

    return buildReport({
        engine: 'postgres',
        sql,
        shape,
        explain,
        analyze,
        tables,
        foreignKeys: foreignKeys.filter((key) => tables.has(key.table)),
        fullScanThreshold,
    }, parsed !== null)
}

const identifier = '"((?:[^"]|"")+)"'

const createIndexPattern = new RegExp(`^CREATE INDEX ${identifier} ON ${identifier}\\.${identifier} \\([^;]+\\);?$`)

const unquote = (name: string): string => name.replaceAll('""', '"')

export const tryIndex = async (client: PgClient, database: string, indexSql: string): Promise<TriedIndex> => {
    const match = createIndexPattern.exec(indexSql.trim())

    if (match === null) {
        throw new InvalidRequestError('Only an index suggested by the advisor can be tried')
    }

    await withConnection(client, database, (connection) => connection.query(indexSql))

    return {
        table: displayName(unquote(match[2]), unquote(match[3])),
        indexName: unquote(match[1]),
    }
}

export const dropIndex = async (client: PgClient, database: string, table: string, indexName: string):
    Promise<void> => {
    const name = await resolveTable(client, database, table)
    const [index] = await select<{
        name: string
    }>(client.pool(database), `
        SELECT indexname AS name FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3
    `, [name.schema, name.table, indexName])

    if (index === undefined) {
        throw new NotFoundError(`Index ${indexName} does not exist on ${table}`)
    }

    await client.pool(database).query(`DROP INDEX ${quote(name.schema)}.${quote(indexName)}`)
}
