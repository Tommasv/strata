import type { AdvisorReport, ExplainRow } from '../advisor/types.js'
import type { EngineKind } from '../config.js'
import type { Engine } from '../drivers/engine.js'
import type { ServerVariable, TableStructure, TableSummary } from '../drivers/types.js'

export type AiContext = {
    text: string
    tables: string[]
    related: string[]
    planError: string | null
}

export type AiContextRequest = {
    database: string
    sql: string
    analyze: boolean
    includeValues: boolean
}

const settingNames: Record<EngineKind, string[]> = {
    mariadb: ['version', 'innodb_buffer_pool_size', 'join_buffer_size', 'sort_buffer_size', 'tmp_table_size',
        'max_heap_table_size', 'optimizer_search_depth', 'long_query_time', 'sql_mode'],
    postgres: ['server_version', 'shared_buffers', 'work_mem', 'effective_cache_size', 'random_page_cost',
        'default_statistics_target', 'jit', 'max_parallel_workers_per_gather'],
    sqlite: ['sqlite_version'],
}

const engineNames: Record<EngineKind, string> = {
    mariadb: 'MariaDB / MySQL',
    postgres: 'PostgreSQL',
    sqlite: 'SQLite',
}

const maxTables = 12

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const kept = /\b(limit|offset|(?:order|group)\s+by)\s+\d+(?:\s+(?:asc|desc))?(?:\s*,\s*\d+(?:\s+(?:asc|desc))?)*/

export const maskLiterals = (sql: string, engine: EngineKind): string => {
    const strings = engine === 'mariadb'
        ? /'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"/g
        : /'(?:[^']|'')*'/g

    return sql
        .replace(strings, '?')
        .replace(new RegExp(`${kept.source}|(?<![\\w$.])-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?(?![\\w$])`, 'gi'),
            (match, keyword: string | undefined) => keyword === undefined ? '?' : match)
}

const plain = (sql: string): string => sql.replace(/[`"[\]]/g, '')

export const tablesInQuery = (sql: string, tables: TableSummary[]): string[] => {
    const text = plain(sql)

    return tables
        .filter((table) => table.type !== 'sequence')
        .filter((table) => new RegExp(`(^|[^\\w$.])${escapeRegExp(table.name)}($|[^\\w$])`, 'i').test(text))
        .map((table) => table.name)
}

const settingsSection = (engine: EngineKind, variables: ServerVariable[]): string[] => {
    const wanted = new Map(variables.map((item) => [item.name, item.value]))
    const lines = settingNames[engine]
        .filter((name) => wanted.has(name))
        .map((name) => `- ${name} = ${wanted.get(name) || '(empty)'}`)

    return lines.length === 0 ? [] : ['Server settings that affect query planning:', ...lines]
}

const sizeLabel = (bytes: number): string => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let size = bytes
    let unit = 0

    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit++
    }

    return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

const tableSection = (structure: TableStructure): string[] => {
    const cardinality = structure.indexes
        .filter((index) => index.cardinality !== null)
        .map((index) => `- ${index.name} (${index.columns.join(', ')}): about ${index.cardinality} distinct values`)
    const referencedBy = structure.referencedBy
        .map((key) => `- ${key.table}.(${key.columns.join(', ')}) → ${structure.table.name}`
            + `.(${key.referencedColumns.join(', ')})${key.inferred ? ', inferred from names' : ''}`)
    const inferred = structure.foreignKeys
        .filter((key) => key.inferred)
        .map((key) => `- (${key.columns.join(', ')}) → ${key.referencedTable}.(${key.referencedColumns.join(', ')})`)

    return [
        `### ${structure.table.name}`,
        `About ${structure.table.estimatedRows} rows, ${sizeLabel(structure.table.sizeBytes)}`
            + `${structure.table.engine ? `, ${structure.table.engine}` : ''}.`,
        '',
        '```sql',
        structure.createSql.trim(),
        '```',
        ...cardinality.length > 0 ? ['', 'Index statistics:', ...cardinality] : [],
        ...inferred.length > 0
            ? ['', 'Relations without a declared foreign key (inferred from names):', ...inferred]
            : [],
        ...referencedBy.length > 0 ? ['', 'Referenced by:', ...referencedBy] : [],
        '',
    ]
}

const cell = (value: string | number | null): string => value === null || Number.isNaN(value)
    ? ''
    : String(value).replace(/\|/g, '\\|')

const planSection = (explain: ExplainRow[], mask: (text: string) => string): string[] => [
    '| id | select | table | access | key | ref | rows | filtered | actual rows | details |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...explain.map((row) => `| ${[
        row.id,
        row.selectType,
        row.table,
        row.type,
        row.key,
        row.ref === null ? null : mask(row.ref),
        row.rows,
        row.filtered,
        row.actualRows,
        mask(row.extra),
    ].map(cell).join(' | ')} |`),
]

const reportSections = (report: AdvisorReport, mask: (text: string) => string): string[] => [
    '## Execution plan',
    '',
    ...planSection(report.explain, mask),
    '',
    ...report.analyze === null ? [] : [
        '## Measured run',
        '',
        `Ran in ${report.analyze.durationMs} ms inside a read-only transaction, returned `
            + `${report.analyze.resultRows} rows and examined about ${report.analyze.examinedRows} rows.`,
        '',
    ],
    '## Findings of the rule-based advisor',
    '',
    ...report.findings.length === 0
        ? ['The rule-based advisor found nothing.']
        : report.findings.flatMap((finding) => [
            `- [${finding.severity}] ${finding.rule}${finding.table ? ` on ${finding.table}` : ''}: ${finding.title}. `
                + mask(finding.detail),
            ...finding.suggestion === null ? [] : [`  Suggested index: ${finding.suggestion.sql}`],
            ...finding.rewrite === null ? [] : [`  Suggested rewrite: ${mask(finding.rewrite)}`],
        ]),
    '',
]

export const buildContext = async (engine: Engine, request: AiContextRequest, timeoutSeconds: number,
    fullScanThreshold: number): Promise<AiContext> => {
    const mask = (text: string): string => request.includeValues ? text : maskLiterals(text, engine.kind)
    const [tables, variables] = await Promise.all([
        engine.listTables(request.database),
        engine.serverVariables().catch(() => []),
    ])
    let report: AdvisorReport | null = null
    let planError: string | null = null

    try {
        report = await engine.advise({
            database: request.database,
            sql: request.sql,
            analyze: request.analyze,
        }, timeoutSeconds, fullScanThreshold)
    } catch (error) {
        planError = (error as Error).message
    }

    const known = new Set(tables.map((table) => table.name))
    const baseTables = new Set(tables.filter((table) => table.type === 'table').map((table) => table.name))
    const used = [...new Set([
        ...tablesInQuery(request.sql, tables),
        ...(report?.explain ?? []).flatMap((row) => row.table !== null && known.has(row.table) ? [row.table] : []),
    ])].slice(0, maxTables)
    const structures = await Promise.all(used.map((name) => engine.describeTable(request.database, name)))
    const related = [...new Set(structures.flatMap((structure) => [
        ...structure.foreignKeys
            .filter((key) => key.referencedDatabase === '' || key.referencedDatabase === request.database)
            .map((key) => key.referencedTable),
        ...structure.referencedBy.map((key) => key.table),
    ]))].filter((name) => baseTables.has(name) && ! used.includes(name)).slice(0, maxTables)
    const relatedStructures = await Promise.all(related.map((name) => engine.describeTable(request.database, name)))

    const text = [
        `# Query to review (${engineNames[engine.kind]}, database \`${request.database}\`)`,
        '',
        '```sql',
        mask(request.sql.trim()),
        '```',
        ...request.includeValues ? [] : ['', 'Literal values in the query and the plan are replaced with ?.'],
        '',
        ...settingsSection(engine.kind, variables),
        '',
        '## Tables the query uses',
        '',
        ...structures.length === 0 ? ['No table of this database was recognised in the query.', ''] : [],
        ...structures.flatMap(tableSection),
        ...relatedStructures.length === 0 ? [] : [
            '## Related tables (one foreign key away)',
            '',
            ...relatedStructures.flatMap(tableSection),
        ],
        ...report === null
            ? ['## Execution plan', '', `The plan could not be read: ${planError}`, '']
            : reportSections(report, mask),
    ].join('\n').replace(/\n{3,}/g, '\n\n').trim()

    return {
        text: `${text}\n`,
        tables: used,
        related,
        planError,
    }
}
