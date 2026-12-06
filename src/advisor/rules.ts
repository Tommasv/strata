import type { Column } from '../drivers/types.js'
import { dayAfter, dropIndexSql, engineName, quoteName, quoteString } from './dialect.js'
import { coveringIndex, indexSuggestion, suggestIndex } from './indexes.js'
import { conditionRewrite, joinRewrite, notExistsRewrite, quotedValueRewrite, unionRewrite } from './rewrite.js'
import type { Predicate } from './shape.js'
import type { AdvisorContext, AdvisorReport, ExplainRow, Finding, TableStats } from './types.js'

type Rule = (context: AdvisorContext) => Finding[]

const textTypes = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set'])

const wideTypes = new Set([
    'tinytext',
    'text',
    'mediumtext',
    'longtext',
    'tinyblob',
    'blob',
    'mediumblob',
    'longblob',
    'json',
])

const tableOf = (context: AdvisorContext, row: ExplainRow): TableStats | null => {
    if (row.table === null) {
        return null
    }

    const reference = context.shape.tables.find((table) => table.alias === row.table || table.name === row.table)

    return context.tables.get(reference?.name ?? row.table) ?? null
}

const rowsOf = (row: ExplainRow, stats: TableStats): number => Math.max(row.rows ?? 0, stats.rows)

const usesTable = (context: AdvisorContext, table: string): boolean =>
    context.shape.predicates.some((predicate) => predicate.table === table)
    || context.shape.joins.some((join) => join.left.table === table || join.right.table === table)

const columnOf = (context: AdvisorContext, table: string | null, name: string): Column | null => {
    if (table === null) {
        return null
    }

    return context.tables.get(table)?.columns.find((column) => column.name === name) ?? null
}

const isIndexed = (context: AdvisorContext, table: string | null, column: string): boolean => {
    if (table === null) {
        return false
    }

    return context.tables.get(table)?.indexes.some((index) => index.columns[0] === column) ?? false
}

const fullScan: Rule = (context) => context.explain.flatMap((row): Finding[] => {
    const stats = tableOf(context, row)

    if (stats === null || (row.access !== 'table-scan' && row.access !== 'index-scan')) {
        return []
    }

    const rows = rowsOf(row, stats)

    if (rows < context.fullScanThreshold) {
        return []
    }

    const filtered = usesTable(context, stats.name) || context.shape.orderBy.some((ref) => ref.table === stats.name)

    if (! filtered) {
        return context.shape.limit === null && row.access === 'table-scan'
            ? [{
                rule: 'reads-whole-table',
                severity: 'info' as const,
                table: stats.name,
                title: `Reads all ~${rows.toLocaleString('en')} rows of ${stats.name}`,
                detail: 'The query has no condition on this table, so every row is read. That is fine for exports, '
                    + 'but add WHERE or LIMIT if the application only needs a part.',
                suggestion: null,
                rewrite: null,
                rewrittenSql: null,
            }]
            : []
    }

    const suggestion = suggestIndex(context.shape, stats, {
        engine: context.engine,
        includeJoins: true,
        includeSort: true,
    })
    const tableScan = row.access === 'table-scan'

    return [{
        rule: tableScan ? 'full-table-scan' : 'full-index-scan',
        severity: tableScan ? 'high' as const : 'medium' as const,
        table: stats.name,
        title: tableScan
            ? `Full table scan of ${stats.name} (~${rows.toLocaleString('en')} rows)`
            : `Full index scan of ${stats.name} (~${rows.toLocaleString('en')} rows)`,
        detail: suggestion === null
            ? 'No index can serve the conditions on this table as written. See the other findings for the reason.'
            : `No index matches the conditions on ${stats.name}, so ${engineName(context.engine)} reads `
                + `${tableScan ? 'every row' : 'the whole index'} and filters afterwards.`,
        suggestion,
        rewrite: null,
        rewrittenSql: null,
    }]
})

const joinBuffer: Rule = (context) => context.explain.flatMap((row) => {
    const stats = tableOf(context, row)

    if (stats === null || ! row.rescans) {
        return []
    }

    const suggestion = suggestIndex(context.shape, stats, {
        engine: context.engine,
        includeJoins: true,
        includeSort: false,
    })

    return [{
        rule: 'join-without-index',
        severity: 'high' as const,
        table: stats.name,
        title: `Join to ${stats.name} has no usable index`,
        detail: (context.engine === 'mariadb'
            ? 'MariaDB buffers rows and compares them in a block nested loop ("Using join buffer"). '
            : `A nested loop reads ${stats.name} again for every row of the other table. `)
            + 'An index on the join column of this table turns it into direct lookups.',
        suggestion,
        rewrite: null,
        rewrittenSql: null,
    }]
})

const sortTable = (context: AdvisorContext): TableStats | null => {
    const source = context.shape.groupBy.length > 0 ? context.shape.groupBy : context.shape.orderBy
    const tables = new Set(source.map((ref) => ref.table))

    if (tables.size !== 1) {
        return null
    }

    const [name] = [...tables]

    return name === null ? null : context.tables.get(name) ?? null
}

const filesort: Rule = (context) => {
    const sorting = context.explain.find((row) => row.sorts)
    const temporary = context.explain.find((row) => row.temporary)
    const findings: Finding[] = []
    const stats = sortTable(context)
    const suggestion = stats === null
        ? null
        : suggestIndex(context.shape, stats, {
            engine: context.engine,
            includeJoins: false,
            includeSort: true,
        })

    if (sorting !== undefined && context.shape.orderBy.length > 0) {
        const rows = sorting.rows ?? 0
        findings.push({
            rule: 'filesort',
            severity: rows >= context.fullScanThreshold ? 'medium' : 'low',
            table: stats?.name ?? null,
            title: `Sorting without an index${context.engine === 'mariadb' ? ' (Using filesort)' : ''}`,
            detail: 'The result is sorted after reading. An index that starts with the equality columns and continues '
                + 'with the ORDER BY columns returns rows already sorted and lets LIMIT stop early.',
            suggestion,
            rewrite: null,
            rewrittenSql: null,
        })
    }

    if (temporary !== undefined && (context.shape.groupBy.length > 0 || context.shape.distinct)) {
        findings.push({
            rule: 'temporary-table',
            severity: 'medium',
            table: stats?.name ?? null,
            title: context.engine === 'postgres'
                ? 'GROUP BY or DISTINCT builds a hash table'
                : 'GROUP BY or DISTINCT builds a temporary table',
            detail: `An index on the grouped columns lets ${engineName(context.engine)} group rows in index order `
                + 'without a temporary table.',
            suggestion: findings.length > 0 ? null : suggestion,
            rewrite: null,
            rewrittenSql: null,
        })
    }

    return findings
}

const rangeRewrite = (context: AdvisorContext, predicate: Predicate): string | null => {
    const column = quoteName(context.engine, predicate.column)
    const quoted = (value: string) => quoteString(context.engine, value)

    if (predicate.kind !== 'eq' || predicate.value === null) {
        return null
    }

    if (predicate.functionName === 'DATE') {
        return `${column} >= ${quoted(predicate.value)} AND ${column} < ${dayAfter(context.engine, predicate.value)}`
    }

    if (predicate.functionName === 'YEAR' && /^\d{4}$/.test(predicate.value)) {
        return `${column} >= '${predicate.value}-01-01' AND ${column} < '${Number(predicate.value) + 1}-01-01'`
    }

    return null
}

const functionOnColumn: Rule = (context) => context.shape.predicates
    .filter((predicate) => predicate.functionName !== null && predicate.functionName !== 'COUNT')
    .flatMap((predicate) => {
        const column = columnOf(context, predicate.table, predicate.column)
        const name = predicate.functionName as string
        const indexed = isIndexed(context, predicate.table, predicate.column)
        const rows = predicate.table === null ? 0 : context.tables.get(predicate.table)?.rows ?? 0

        if (! indexed && rows < context.fullScanThreshold) {
            return []
        }

        const caseInsensitive = (name === 'LOWER' || name === 'UPPER') && column?.collation?.endsWith('_ci') === true
        let rewrite = rangeRewrite(context, predicate)

        if (rewrite === null && caseInsensitive && predicate.value !== null) {
            rewrite = `${quoteName(context.engine, predicate.column)} = ${quoteString(context.engine, predicate.value)}`
        }

        return [{
            rule: 'function-on-column',
            severity: indexed ? 'high' as const : 'medium' as const,
            table: predicate.table,
            title: `${name}() around ${predicate.column} prevents index use`,
            detail: caseInsensitive
                ? `${predicate.column} uses the case-insensitive collation ${column?.collation}, so ${name}() is not `
                    + 'needed; compare the column directly and the index can be used.'
                : `${engineName(context.engine)} cannot use an index on ${predicate.column} when the column is `
                    + `wrapped in ${name}(). `
                    + (rewrite !== null
                        ? 'Rewrite the condition as a range on the bare column.'
                        : context.engine === 'mariadb'
                            ? 'Rewrite the condition on the bare column, or add a generated column with the '
                                + 'expression and index that.'
                            : 'Rewrite the condition on the bare column, or create an index on the same expression.'),
            suggestion: null,
            rewrite,
            rewrittenSql: rewrite === null
                ? null
                : conditionRewrite(context.sql, context.engine, predicate.column, name, rewrite),
        }]
    })

const leadingWildcard: Rule = (context) => context.shape.predicates
    .filter((predicate) => predicate.kind === 'like' && predicate.leadingWildcard)
    .map((predicate) => ({
        rule: 'leading-wildcard',
        severity: 'medium',
        table: predicate.table,
        title: `LIKE with a leading wildcard on ${predicate.column}`,
        detail: 'A pattern that starts with % or _ cannot use a B-tree index, so every row is checked. Use a prefix '
            + {
                mariadb: 'pattern (\'abc%\') or a FULLTEXT index with MATCH … AGAINST for word search.',
                postgres: 'pattern (\'abc%\'), a trigram index (pg_trgm) or full-text search for word search.',
                sqlite: 'pattern (\'abc%\') or an FTS5 virtual table for word search.',
            }[context.engine],
        suggestion: null,
        rewrite: null,
        rewrittenSql: null,
    }))

const stringNumberMismatch = (context: AdvisorContext, predicate: Predicate): boolean => {
    const column = columnOf(context, predicate.table, predicate.column)

    return column !== null && textTypes.has(column.dataType) && predicate.literal === 'number'
        && predicate.functionName === null
}

const typeConversion: Rule = (context) => {
    const findings: Finding[] = context.shape.predicates
        .filter((predicate) => stringNumberMismatch(context, predicate))
        .map((predicate) => ({
            rule: 'implicit-conversion',
            severity: 'high',
            table: predicate.table,
            title: `${predicate.column} is a string but is compared with a number`,
            detail: `${engineName(context.engine)} converts every value of the column to a number before comparing, `
                + 'so an index on it cannot be used. Quote the value.',
            suggestion: null,
            rewrite: `${quoteName(context.engine, predicate.column)} = `
                + quoteString(context.engine, predicate.value ?? '123'),
            rewrittenSql: predicate.value === null
                ? null
                : quotedValueRewrite(context.sql, context.engine, predicate.column),
        }))

    for (const join of context.shape.joins) {
        const left = columnOf(context, join.left.table, join.left.column)
        const right = columnOf(context, join.right.table, join.right.column)

        if (left === null || right === null) {
            continue
        }

        const typeMismatch = textTypes.has(left.dataType) !== textTypes.has(right.dataType)
        const collationMismatch = left.collation !== null && right.collation !== null
            && left.collation !== right.collation

        if (typeMismatch || collationMismatch) {
            findings.push({
                rule: 'join-type-mismatch',
                severity: 'high',
                table: join.right.table,
                title: `Join ${join.left.table}.${join.left.column} = ${join.right.table}.${join.right.column} `
                    + 'compares different types',
                detail: typeMismatch
                    ? `${left.columnType} is joined with ${right.columnType}; the conversion stops index use. `
                        + 'Make both columns the same type.'
                    : `The collations differ (${left.collation} vs ${right.collation}); an index on one side `
                        + 'cannot be used. Align the collations.',
                suggestion: null,
                rewrite: null,
                rewrittenSql: null,
            })
        }
    }

    return findings
}

const orAcrossColumns: Rule = (context) => context.shape.orAcrossColumns
    ? [{
        rule: 'or-across-columns',
        severity: 'low',
        table: null,
        title: 'OR combines conditions on different columns',
        detail: 'One composite index cannot serve both sides of the OR. '
            + {
                mariadb: 'MariaDB may use index merge; ',
                postgres: 'PostgreSQL can combine two single-column indexes in a bitmap OR; ',
                sqlite: 'SQLite may run a multi-index OR; ',
            }[context.engine]
            + 'otherwise split the query into UNION (or UNION ALL) of two indexed queries.',
        suggestion: null,
        rewrite: null,
        rewrittenSql: unionRewrite(context.sql, context.engine),
    }]
    : []

const selectStar: Rule = (context) => context.shape.selectStar.flatMap((name) => {
    const stats = context.tables.get(name)
    const wide = stats?.columns.filter((column) => wideTypes.has(column.dataType)) ?? []

    if (wide.length === 0 && context.shape.tables.length < 2) {
        return []
    }

    return [{
        rule: 'select-star',
        severity: 'low' as const,
        table: name,
        title: `SELECT * on ${name}`,
        detail: wide.length > 0
            ? `${name} has large columns (${wide.map((column) => column.name).join(', ')}); SELECT * reads and sends `
                + 'them even when they are not needed and prevents covering indexes.'
            : 'With joins, SELECT * returns every column of every table and prevents covering indexes. '
                + 'List the columns you need.',
        suggestion: null,
        rewrite: null,
        rewrittenSql: null,
    }]
})

const largeOffset: Rule = (context) => context.shape.offset !== null && context.shape.offset >= 1000
    ? [{
        rule: 'large-offset',
        severity: 'medium',
        table: null,
        title: `OFFSET ${context.shape.offset.toLocaleString('en')} reads and discards rows`,
        detail: `${engineName(context.engine)} still produces all skipped rows. Use keyset pagination: remember the `
            + 'last sort key and continue with WHERE key > last ORDER BY key LIMIT n.',
        suggestion: null,
        rewrite: 'WHERE id > :last_id ORDER BY id LIMIT 50',
        rewrittenSql: null,
    }]
    : []

const subqueries: Rule = (context) => {
    const findings: Finding[] = []

    if (context.explain.some((row) => row.dependent)) {
        findings.push({
            rule: 'dependent-subquery',
            severity: 'medium',
            table: null,
            title: 'Correlated subquery runs once per outer row',
            detail: `The plan contains a ${{
                mariadb: 'DEPENDENT SUBQUERY',
                postgres: 'SubPlan',
                sqlite: 'CORRELATED SCALAR SUBQUERY',
            }[context.engine]}. `
                + 'Rewrite it as a JOIN or EXISTS with an index on the correlated column.',
            suggestion: null,
            rewrite: null,
            rewrittenSql: joinRewrite(context.sql, context.engine),
        })
    }

    if (context.shape.notInSubquery) {
        findings.push({
            rule: 'not-in-subquery',
            severity: 'low',
            table: null,
            title: 'NOT IN (SELECT …)',
            detail: 'If the subquery returns a NULL, NOT IN returns no rows at all. NOT EXISTS has the expected '
                + 'meaning and is usually optimised better.',
            suggestion: null,
            rewrite: 'WHERE NOT EXISTS (SELECT 1 FROM … WHERE …)',
            rewrittenSql: notExistsRewrite(context.sql, context.engine),
        })
    }

    return findings
}

const examinedRatio: Rule = (context) => {
    const analyze = context.analyze

    if (analyze === null || analyze.examinedRows < context.fullScanThreshold
        || analyze.examinedRows < 100 * Math.max(analyze.resultRows, 1)) {
        return []
    }

    return [{
        rule: 'examined-vs-returned',
        severity: 'medium',
        table: null,
        title: `Examined ${analyze.examinedRows.toLocaleString('en')} rows to return `
            + `${analyze.resultRows.toLocaleString('en')}`,
        detail: 'The query reads far more rows than it returns. The findings above show which table to index.',
        suggestion: null,
        rewrite: null,
        rewrittenSql: null,
    }]
}

const redundantIndexes: Rule = (context) => {
    const findings: Finding[] = []
    const referenced = new Set(context.shape.tables.map((table) => table.name))

    for (const stats of context.tables.values()) {
        if (! referenced.has(stats.name)) {
            continue
        }

        for (const index of stats.indexes) {
            if (index.unique || index.primary || index.type === 'FULLTEXT') {
                continue
            }

            const wider = coveringIndex(stats.indexes.filter((other) => other !== index
                && other.columns.length >= index.columns.length && other.type !== 'FULLTEXT'), index.columns)

            if (wider !== null) {
                findings.push({
                    rule: 'redundant-index',
                    severity: 'low',
                    table: stats.name,
                    title: `Index ${index.name} is redundant`,
                    detail: `${wider.name} starts with the same columns (${index.columns.join(', ')}), `
                        + `so ${index.name} `
                        + 'only costs space and slows down writes. Check that no query forces it by name first.',
                    suggestion: null,
                    rewrite: dropIndexSql(context.engine, stats.name, index.name),
                    rewrittenSql: null,
                })
            }
        }
    }

    return findings
}

const writesTo = (context: AdvisorContext): Set<string> => context.shape.type === 'delete'
    || context.shape.type === 'update'
    ? new Set(context.shape.tables.map((table) => table.name))
    : new Set()

const usesColumns = (context: AdvisorContext, table: string, columns: string[]): boolean =>
    context.shape.predicates.some((predicate) => predicate.table === table && predicate.column === columns[0])
    || context.shape.joins.some((join) => [join.left, join.right].some((side) => side.table === table
        && side.column === columns[0]))

const foreignKeyWithoutIndex: Rule = (context) => {
    const written = writesTo(context)

    return context.foreignKeys.flatMap((key): Finding[] => {
        const stats = context.tables.get(key.table)
        const parentChanged = written.has(key.referencedTable) && key.referencedTable !== key.table

        if (stats === undefined || coveringIndex(stats.indexes, key.columns) !== null
            || (! parentChanged && ! usesColumns(context, key.table, key.columns))) {
            return []
        }

        const columns = key.columns.join(', ')

        return [{
            rule: 'foreign-key-without-index',
            severity: stats.rows >= context.fullScanThreshold ? 'high' : 'medium',
            table: key.table,
            title: `Foreign key ${key.name} on ${key.table} (${columns}) has no index`,
            detail: parentChanged
                ? `Every ${context.shape.type.toUpperCase()} on ${key.referencedTable} looks up referencing rows in `
                    + `${key.table}. Without an index on ${columns}, ${engineName(context.engine)} reads the whole `
                    + 'table for each changed row.'
                : `Joins and lookups by ${columns} have to read the whole ${key.table} table. `
                    + `${engineName(context.engine)} does not create indexes for foreign keys automatically.`,
            suggestion: indexSuggestion(stats, key.columns, context.engine, `Index on the foreign key ${key.name}`),
            rewrite: null,
            rewrittenSql: null,
        }]
    })
}

export const rules: Rule[] = [
    fullScan,
    joinBuffer,
    filesort,
    functionOnColumn,
    leadingWildcard,
    typeConversion,
    orAcrossColumns,
    selectStar,
    largeOffset,
    subqueries,
    examinedRatio,
    redundantIndexes,
    foreignKeyWithoutIndex,
]

const severityOrder = {
    high: 0,
    medium: 1,
    low: 2,
    info: 3,
}

const rowsRead = (context: AdvisorContext, table: string | null): number => Math.max(0, ...context.explain
    .filter((row) => table !== null && tableOf(context, row)?.name === table)
    .map((row) => row.actualRows ?? row.rows ?? 0))

export const runRules = (context: AdvisorContext): Finding[] => {
    const findings = rules.flatMap((rule) => rule(context))
    const seen = new Set<string>()

    for (const finding of findings) {
        if (finding.suggestion !== null) {
            if (seen.has(finding.suggestion.sql)) {
                finding.suggestion = null
            } else {
                seen.add(finding.suggestion.sql)
            }
        }
    }

    return findings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]
        || rowsRead(context, b.table) - rowsRead(context, a.table))
}

const sentence = (title: string): string => /^[A-Z][a-z]/.test(title)
    ? title.charAt(0).toLowerCase() + title.slice(1)
    : title

export const headlineOf = (context: AdvisorContext, findings: Finding[]): string | null => {
    const [top] = findings

    if (top === undefined || (top.severity !== 'high' && top.severity !== 'medium')) {
        return null
    }

    const cause = top.suggestion === null
        ? sentence(top.title)
        : `no index on ${top.suggestion.table} (${top.suggestion.columns.join(', ')})`
    const rows = rowsRead(context, top.table)

    if (context.analyze !== null) {
        return `Examines ${context.analyze.examinedRows.toLocaleString('en')} rows to return `
            + `${context.analyze.resultRows.toLocaleString('en')}: ${cause}`
    }

    return rows > 0 && top.suggestion !== null
        ? `Reads ~${rows.toLocaleString('en')} rows of ${top.table}: ${cause}`
        : top.title
}

export const buildReport = (context: AdvisorContext, parsed: boolean): AdvisorReport => {
    const findings = runRules(context)

    return {
        headline: headlineOf(context, findings),
        explain: context.explain,
        analyze: context.analyze,
        findings,
        parsed,
    }
}
