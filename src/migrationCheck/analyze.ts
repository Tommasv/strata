import {
    algorithmAllowed,
    behaviorOf,
    combine,
    lockAllowed,
    type Behavior,
    type OperationKind,
} from './behavior.js'
import {
    classifyTypeChange,
    columnNameOf,
    createdTable,
    indexColumns,
    parseColumnDefinition,
    parseIndexDefinition,
    type ColumnModel,
    type IndexModel,
    type TableModel,
} from './model.js'
import { ruleTitles, type RuleId } from './rules.js'
import type { ServerTarget } from './target.js'
import { isName, join, splitTopLevel, tokenize, type SourceStatement, type Token } from './tokens.js'

export type Severity = 'error' | 'warning' | 'info'

export type Effect = 'none' | 'instant' | 'in-place' | 'rebuild' | 'blocking'

export type Finding = {
    rule: RuleId
    severity: Severity
    title: string
    detail: string
    safer: string | null
}

export type Operation = {
    kind: OperationKind
    clause: string
    algorithm: Behavior['algorithm']
    lock: Behavior['lock']
    rebuild: boolean
}

export type StatementReport = {
    file: string | null
    line: number
    sql: string
    table: string | null
    tableBytes: number | null
    tableRows: number | null
    effect: Effect
    algorithm: Behavior['algorithm'] | null
    lock: Behavior['lock'] | null
    estimateSeconds: number | null
    operations: Operation[]
    findings: Finding[]
}

export type MigrationReport = {
    target: ServerTarget & {
        source: 'server' | 'given'
    }
    database: string | null
    statements: StatementReport[]
    counts: Record<Severity, number>
}

export type IndexUse = {
    reads: number | null
    queries: string[]
    source: string
}

export type AnalyzeOptions = {
    target: ServerTarget
    source: 'server' | 'given'
    database: string | null
    lookup: (table: string) => Promise<TableModel | null>
    indexUse: (table: string, index: string) => Promise<IndexUse | null>
}

export const throughput = {
    copyBytesPerSecond: 28 * 1024 * 1024,
    rebuildBytesPerSecond: 48 * 1024 * 1024,
    indexBytesPerSecond: 120 * 1024 * 1024,
}

const smallRows = 1000

const batchRows = 50000

type Hints = {
    algorithm: string | null
    lock: string | null
}

type ClauseResult = {
    kind: OperationKind
    clause: string
    findings: Finding[]
}

type Context = {
    options: AnalyzeOptions
    tables: Map<string, TableModel | null>
    foreignKeyChecks: boolean
    altered: Map<string, number>
    filled: Set<string>
    createdIn: Map<string, string | null>
    file: string | null
}

const finding = (rule: RuleId, severity: Severity, detail: string, safer: string | null = null): Finding => ({
    rule,
    severity,
    title: ruleTitles[rule],
    detail,
    safer,
})

const tableNameAt = (tokens: Token[], index: number): {
    name: string
    end: number
} => {
    let at = index

    if (tokens[at + 1]?.value === '.' && isName(tokens[at + 2])) {
        at += 2
    }

    return {
        name: columnNameOf(tokens[at]),
        end: at + 1,
    }
}

const skipWords = (tokens: Token[], index: number, words: string[]): number => {
    let at = index

    while (tokens[at]?.kind === 'word' && words.includes(tokens[at].value)) {
        at++
    }

    return at
}

const quote = (name: string): string => `\`${name.replaceAll('`', '``')}\``

const seconds = (value: number): string => value < 1
    ? 'under a second'
    : value < 90 ? `about ${Math.round(value)} s` : value < 5400 ? `about ${Math.round(value / 60)} min`
        : `about ${(value / 3600).toFixed(1)} h`

const megabytes = (bytes: number): string => bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${(bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1)} MB`

const describeTable = (table: TableModel | null): string => {
    if (table === null) {
        return 'the table size is unknown'
    }

    if (table.createdHere) {
        return 'the table is created by this migration, so it is empty'
    }

    return table.sizeBytes === null
        ? 'the table size is unknown'
        : `the table has about ${(table.rows ?? 0).toLocaleString('en')} rows, ${megabytes(table.sizeBytes)}`
}

const lookupTable = async (context: Context, name: string): Promise<TableModel | null> => {
    if (! context.tables.has(name)) {
        context.tables.set(name, await context.options.lookup(name).catch(() => null))
    }

    const table = context.tables.get(name) ?? null

    if (table?.createdHere === true && context.createdIn.has(name) && context.createdIn.get(name) !== context.file) {
        table.createdHere = false
        table.sizeBytes = null
        table.rows = null
        context.createdIn.delete(name)
    }

    return table
}

const findColumn = (table: TableModel | null, name: string): ColumnModel | undefined =>
    table?.columns.find((column) => column.name.toLowerCase() === name.toLowerCase())

const placeColumn = (table: TableModel, column: ColumnModel, first: boolean, after: string | null): void => {
    table.columns = table.columns.filter((item) => item.name.toLowerCase() !== column.name.toLowerCase())

    if (first) {
        table.columns.unshift(column)

        return
    }

    const at = after === null ? -1 : table.columns.findIndex((item) => item.name.toLowerCase() === after.toLowerCase())
    table.columns.splice(at === -1 ? table.columns.length : at + 1, 0, column)
}

const addColumn = (tokens: Token[], start: number, table: TableModel | null): ClauseResult[] => {
    const name = columnNameOf(tokens[start])
    const definition = parseColumnDefinition(name, tokens, start + 1)
    const { column, position } = definition
    const findings: Finding[] = []
    const kind: OperationKind = column.generated === 'stored'
        ? 'add-column-stored'
        : column.generated === 'virtual'
            ? 'add-column-virtual'
            : column.autoIncrement
                ? 'add-column-auto-increment'
                : position.first || position.after !== null ? 'add-column-positioned' : 'add-column'

    if (! column.nullable && ! column.hasDefault && column.generated === null && ! column.autoIncrement
        && table?.createdHere !== true) {
        findings.push(finding('not-null-without-default', 'warning', `${quote(name)} is NOT NULL without a DEFAULT. `
            + 'Existing rows get the implicit default of the type (0, \'\' or a zero date), and every INSERT of the '
            + 'running application that does not list the column fails in strict mode until the new code is deployed.',
        'Give the column a DEFAULT, deploy the code that writes it, then drop the default if you need to:\n'
            + `ALTER TABLE … ADD COLUMN ${quote(name)} ${join(tokens.slice(start + 1)).replace(/\bnot null\b/i,
                'NOT NULL DEFAULT <value>')}`))
    }

    if (table !== null) {
        placeColumn(table, column, position.first, position.after)
    }

    const results: ClauseResult[] = [{
        kind,
        clause: join(tokens),
        findings,
    }]

    if (definition.inlineKey !== null) {
        results.push({
            kind: definition.inlineKey === 'primary' ? 'add-primary-key' : 'add-unique',
            clause: join(tokens),
            findings: [],
        })
    }

    return results
}

const modifyColumn = (
    context: Context,
    tokens: Token[],
    oldName: string,
    start: number,
    table: TableModel | null,
): ClauseResult[] => {
    const newName = columnNameOf(tokens[start])
    const definition = parseColumnDefinition(newName, tokens, start + 1)
    const clause = join(tokens)
    const before = findColumn(table, oldName)
    const results: ClauseResult[] = []
    const renamed = newName.toLowerCase() !== oldName.toLowerCase()

    if (renamed) {
        results.push({
            kind: 'rename-column',
            clause,
            findings: table?.createdHere === true
                ? []
                : [renameFinding(`column ${quote(oldName)} to ${quote(newName)}`)],
        })
    }

    if (table === null || before === undefined) {
        results.push({
            kind: 'unknown',
            clause,
            findings: [finding('unrecognized', 'warning', `The current definition of ${quote(oldName)} is unknown, `
                + 'so Strata cannot tell whether the change is instant or copies the table. Check against a connected '
                + 'database, or include the CREATE TABLE of the table in the checked files.')],
        })

        return results
    }

    const change = classifyTypeChange(before.type, definition.column.type, table.charset)
    const after: ColumnModel = definition.column

    if (change.kind !== 'none') {
        results.push({
            kind: change.kind,
            clause,
            findings: change.lossy === null || table.createdHere
                ? []
                : [finding('lossy-type-change', 'error', `${quote(oldName)}: ${change.lossy}.`, 'Check the data '
                    + 'first, for example SELECT COUNT(*) … WHERE the value would not fit, or add a new column, copy '
                    + 'the values in batches, switch the code and drop the old column later.')],
        })
    }

    if (before.nullable && ! after.nullable && ! before.autoIncrement) {
        const filled = context.filled.has(`${table.name}.${oldName}`.toLowerCase())
        results.push({
            kind: 'make-not-null',
            clause,
            findings: table.createdHere ? [] : [finding('not-null-existing-column', filled ? 'info' : 'warning',
                `${filled ? 'The migration fills the NULLs first. ' : ''}${quote(oldName)} `
                + 'becomes NOT NULL: the ALTER fails if a row holds NULL, and in non-strict mode NULLs silently turn '
                + 'into the default of the type.', `Fill the NULLs in batches first:\nUPDATE … SET ${quote(oldName)} = `
                + `<value> WHERE ${quote(oldName)} IS NULL LIMIT 10000; -- repeat until no row changes`)],
        })
    } else if (! before.nullable && after.nullable) {
        results.push({
            kind: 'make-nullable',
            clause,
            findings: [],
        })
    }

    const index = table.columns.indexOf(before)
    const previous = index > 0 ? table.columns[index - 1].name.toLowerCase() : null
    const moved = definition.position.first
        ? index !== 0
        : definition.position.after !== null && definition.position.after.toLowerCase() !== previous

    if (moved) {
        results.push({
            kind: 'reorder-column',
            clause,
            findings: [],
        })
    }

    if (results.filter((result) => result.kind !== 'rename-column').length === 0) {
        results.push({
            kind: 'column-comment',
            clause,
            findings: [],
        })
    }

    placeColumn(table, after, definition.position.first, moved ? definition.position.after : previous)

    if (! moved && ! definition.position.first) {
        table.columns = table.columns.map((column) => column.name === after.name ? after : column)
    }

    for (const item of table.indexes) {
        item.columns = item.columns.map((column) => column.toLowerCase() === oldName.toLowerCase() ? newName : column)
    }

    return results
}

const renameFinding = (what: string): Finding => finding('rename', 'warning', `Renaming ${what} breaks every `
    + 'running instance of the application that still uses the old name, from the moment the statement finishes until '
    + 'the new code is deployed.', 'Expand and contract: add the new name (a new column, or a view for a table), '
    + 'deploy code that works with both, move the data, and drop the old name in a later migration.')

const dropColumn = (tokens: Token[], name: string, table: TableModel | null): ClauseResult => {
    const indexed = table?.indexes.some((index) => index.columns.some((column) =>
        column.toLowerCase() === name.toLowerCase())) ?? false

    if (table !== null) {
        table.columns = table.columns.filter((column) => column.name.toLowerCase() !== name.toLowerCase())
        table.indexes = table.indexes.filter((index) => ! index.columns.some((column) =>
            column.toLowerCase() === name.toLowerCase()))
    }

    return {
        kind: indexed ? 'drop-column-indexed' : 'drop-column',
        clause: join(tokens),
        findings: table?.createdHere === true ? [] : [finding('drop-column', 'warning', `Dropping ${quote(name)} `
            + 'deletes its data for good, and the running application fails on every query that still names it.',
        'Deploy code that no longer reads or writes the column first, keep a backup (save a Strata state), and drop '
            + 'the column in a later migration.')],
    }
}

const indexDetail = (use: IndexUse): string => {
    const reads = use.reads === null ? '' : `${use.reads.toLocaleString('en')} reads`
    const queries = use.queries.length === 0 ? '' : `${use.queries.length} recorded `
        + `${use.queries.length === 1 ? 'query' : 'queries'} use it, for example: ${use.queries[0].slice(0, 160)}`

    return [reads, queries].filter((part) => part !== '').join('; ')
}

const dropIndex = async (context: Context, tokens: Token[], name: string, table: TableModel | null, tableName: string):
    Promise<ClauseResult> => {
    const findings: Finding[] = []

    if (table?.createdHere !== true) {
        const use = await context.options.indexUse(tableName, name).catch(() => null)
        const hide = context.options.target.flavor === 'mariadb'
            ? `ALTER TABLE ${quote(tableName)} ALTER INDEX ${quote(name)} IGNORED; -- MariaDB 10.6 and newer`
            : `ALTER TABLE ${quote(tableName)} ALTER INDEX ${quote(name)} INVISIBLE;`
        const safer = `Hide the index first, watch the slow queries for a while, then drop it:\n${hide}`

        if (use !== null && ((use.reads ?? 0) > 0 || use.queries.length > 0)) {
            findings.push(finding('drop-used-index', 'error', `${quote(name)} is in use (${use.source}): `
                + `${indexDetail(use)}.`, safer))
        } else if (use === null) {
            findings.push(finding('drop-used-index', 'info', `Strata has no usage data for ${quote(name)}, so it `
                + 'cannot tell whether queries rely on it. Turn on query collection for the database to find out.',
            safer))
        }
    }

    if (table !== null) {
        table.indexes = table.indexes.filter((index) => index.name.toLowerCase() !== name.toLowerCase())
    }

    return {
        kind: 'drop-index',
        clause: join(tokens),
        findings,
    }
}

const addIndex = (tokens: Token[], index: IndexModel, table: TableModel | null, tableName: string): ClauseResult => {
    const findings: Finding[] = []
    const kind: OperationKind = index.kind === 'primary'
        ? 'add-primary-key'
        : index.kind === 'unique'
            ? 'add-unique'
            : index.kind === 'fulltext' ? 'add-fulltext' : index.kind === 'spatial' ? 'add-spatial' : 'add-index'

    if ((index.kind === 'unique' || index.kind === 'primary') && table?.createdHere !== true) {
        const columns = index.columns.map(quote).join(', ')
        findings.push(finding('unique-index', 'info', `The ${index.kind === 'primary' ? 'primary key' : 'unique '
            + 'index'} fails if ${columns} already holds duplicates, and with LOCK=NONE also when a duplicate is `
            + 'written while the index is being built.', `Look for duplicates first:\nSELECT ${columns}, COUNT(*) FROM `
            + `${quote(tableName)} GROUP BY ${columns} HAVING COUNT(*) > 1 LIMIT 10;`))
    }

    if (table !== null) {
        table.indexes = table.indexes.filter((item) => index.kind !== 'primary' || item.kind !== 'primary')
        table.indexes.push(index)
    }

    return {
        kind,
        clause: join(tokens),
        findings,
    }
}

const addForeignKey = (context: Context, tokens: Token[], table: TableModel | null, tableName: string):
    ClauseResult => {
    const columns = indexColumns(tokens, tokens.findIndex((token) => token.value === 'foreign'))
    const references = tokens.findIndex((token) => token.value === 'references')
    const parent = references === -1 ? '' : tableNameAt(tokens, references + 1).name
    const findings: Finding[] = []

    if (table?.createdHere !== true) {
        findings.push(finding('foreign-key', context.foreignKeyChecks ? 'warning' : 'info', context.foreignKeyChecks
            ? 'With foreign_key_checks on, adding a foreign key copies the whole table and blocks writes to it, and '
                + `the referenced table ${quote(parent)} is locked against changes for the whole time.`
            : 'foreign_key_checks is off, so the key is added without a table copy, but existing rows are not checked.',
        `Check for orphans first, then add the key without the copy:\nSELECT COUNT(*) FROM ${quote(tableName)} c `
            + `LEFT JOIN ${quote(parent)} p ON p.<key> = c.${quote(columns[0] ?? '<column>')} WHERE c.`
            + `${quote(columns[0] ?? '<column>')} IS NOT NULL AND p.<key> IS NULL;\nSET foreign_key_checks = 0;\n`
            + `ALTER TABLE ${quote(tableName)} ${join(tokens)}, ALGORITHM=INPLACE, LOCK=NONE;\n`
            + 'SET foreign_key_checks = 1;'))
    }

    if (table !== null && columns.length > 0 && ! table.indexes.some((index) => index.columns[0]?.toLowerCase()
        === columns[0].toLowerCase())) {
        table.indexes.push({
            name: columns[0],
            columns,
            kind: 'index',
        })
    }

    return {
        kind: context.foreignKeyChecks ? 'add-foreign-key' : 'add-foreign-key-unchecked',
        clause: join(tokens),
        findings,
    }
}

const alterClause = async (
    context: Context,
    tokens: Token[],
    table: TableModel | null,
    tableName: string,
    hints: Hints,
): Promise<ClauseResult[]> => {
    const word = (at: number): string => tokens[at]?.kind === 'word' ? tokens[at].value : ''
    const clause = join(tokens)
    const single = (kind: OperationKind, findings: Finding[] = []): ClauseResult[] => [{
        kind,
        clause,
        findings,
    }]
    const first = word(0)

    if (first === 'algorithm' || first === 'lock') {
        const value = tokens[tokens[1]?.value === '=' ? 2 : 1]?.value ?? 'default'
        hints[first] = value

        return []
    }

    if (first === 'add') {
        if (word(1) === 'constraint' || ['primary', 'unique', 'index', 'key', 'fulltext', 'spatial', 'foreign', 'check']
            .includes(word(1))) {
            const rest = tokens.slice(1)

            if (rest.some((token) => token.value === 'foreign') && rest.some((token) => token.value === 'references')) {
                return [addForeignKey(context, rest, table, tableName)]
            }

            if (rest.some((token, at) => token.value === 'check' && (at === 0 || rest[at - 1].kind !== 'word'
                || ['constraint'].includes(rest[at - 2]?.value ?? '') || at <= 2))) {
                return single('add-check')
            }

            const index = parseIndexDefinition(rest)

            if (index !== null) {
                return [addIndex(rest, index, table, tableName)]
            }
        }

        const start = skipWords(tokens, 1, ['column', 'if', 'not', 'exists'])

        if (tokens[start]?.value === '(') {
            const inner = tokens.slice(start + 1, -1)

            return splitTopLevel(inner).flatMap((part) => addColumn(part, 0, table))
        }

        return addColumn(tokens, start, table)
    }

    if (first === 'drop') {
        const second = word(1)

        if (second === 'primary') {
            if (table !== null) {
                table.indexes = table.indexes.filter((index) => index.kind !== 'primary')
            }

            return single('drop-primary-key')
        }

        if (second === 'index' || second === 'key') {
            const at = skipWords(tokens, 2, ['if', 'exists'])

            return [await dropIndex(context, tokens, columnNameOf(tokens[at]), table, tableName)]
        }

        if (second === 'foreign') {
            return single('drop-foreign-key')
        }

        if (second === 'check' || second === 'constraint') {
            return single('drop-check')
        }

        const at = skipWords(tokens, 1, ['column', 'if', 'exists'])

        return [dropColumn(tokens, columnNameOf(tokens[at]), table)]
    }

    if (first === 'modify') {
        const at = skipWords(tokens, 1, ['column', 'if', 'exists'])

        return modifyColumn(context, tokens, columnNameOf(tokens[at]), at, table)
    }

    if (first === 'change') {
        const at = skipWords(tokens, 1, ['column', 'if', 'exists'])

        return modifyColumn(context, tokens, columnNameOf(tokens[at]), at + 1, table)
    }

    if (first === 'alter') {
        if (word(1) === 'index' || word(1) === 'key') {
            return single('table-option')
        }

        const at = skipWords(tokens, 1, ['column'])
        const action = tokens.slice(at + 1).map((token) => token.value).join(' ')

        if (action.startsWith('set default')) {
            return single('set-default')
        }

        if (action.startsWith('drop default')) {
            return single('drop-default')
        }

        return single('column-comment')
    }

    if (first === 'rename') {
        const second = word(1)

        if (second === 'column') {
            const from = columnNameOf(tokens[2])
            const to = columnNameOf(tokens[4])
            const column = findColumn(table, from)

            if (column !== undefined) {
                column.name = to
            }

            return single('rename-column', table?.createdHere === true
                ? []
                : [renameFinding(`column ${quote(from)} to ${quote(to)}`)])
        }

        if (second === 'index' || second === 'key') {
            return single('rename-index')
        }

        const at = skipWords(tokens, 1, ['to', 'as'])

        return single('rename-table', table?.createdHere === true
            ? []
            : [renameFinding(`table ${quote(tableName)} to ${quote(tableNameAt(tokens, at).name)}`)])
    }

    if (first === 'convert') {
        return single('convert-charset', table?.createdHere === true ? [] : [finding('lossy-type-change', 'warning',
            'Converting the character set rewrites every text column; characters the new set cannot store are lost, '
                + 'and longer byte lengths can push VARCHAR columns over index limits.')])
    }

    if (first === 'force' || first === 'engine' || first === 'row_format' || first === 'key_block_size') {
        return single('rebuild')
    }

    if (first === 'auto_increment') {
        return single('auto-increment')
    }

    if (['comment', 'default', 'character', 'charset', 'collate', 'stats_persistent', 'stats_auto_recalc',
        'stats_sample_pages'].includes(first)) {
        return single('table-option')
    }

    return single('unknown', [finding('unrecognized', 'warning', `Strata does not recognise the clause "${clause}"; `
        + 'it assumes the server copies the table.')])
}

const effectOf = (behavior: Behavior, kinds: OperationKind[]): Effect => {
    if (behavior.lock !== 'none' && ! kinds.every((kind) => kind === 'rename-table')) {
        return 'blocking'
    }

    if (behavior.rebuild) {
        return 'rebuild'
    }

    return behavior.algorithm === 'instant' ? 'instant' : 'in-place'
}

const estimate = (effect: Effect, copied: boolean, table: TableModel | null): number | null => {
    if (table === null || table.sizeBytes === null) {
        return null
    }

    if (effect === 'blocking') {
        return table.sizeBytes / throughput.copyBytesPerSecond
    }

    if (effect === 'rebuild') {
        return table.sizeBytes / (copied ? throughput.copyBytesPerSecond : throughput.rebuildBytesPerSecond)
    }

    return effect === 'in-place' ? table.sizeBytes / throughput.indexBytesPerSecond : 0
}

const hintsFor = (behavior: Behavior, target: ServerTarget, kinds: OperationKind[]): string => {
    if (kinds.every((kind) => kind === 'rename-table')) {
        return ''
    }

    if (behavior.algorithm === 'instant') {
        return 'ALGORITHM=INSTANT'
    }

    if (behavior.algorithm === 'inplace' && ! behavior.rebuild && target.flavor === 'mariadb') {
        return `ALGORITHM=NOCOPY, LOCK=${behavior.lock.toUpperCase()}`
    }

    if (behavior.algorithm === 'copy') {
        return behavior.lock === 'none' ? 'ALGORITHM=COPY, LOCK=NONE' : ''
    }

    return `ALGORITHM=INPLACE, LOCK=${behavior.lock.toUpperCase()}`
}

const withoutHints = (sql: string): string => sql.replace(/;\s*$/, '')
    .replace(/,\s*(algorithm|lock)\s*=?\s*\w+/gi, '')
    .replace(/\s+(algorithm|lock)\s*=?\s*\w+\s*,/gi, ' ')
    .trim()

const splitAdvice = (tableName: string, results: ClauseResult[], target: ServerTarget): string | null => {
    const behaviors = results.map((result) => behaviorOf(result.kind, target))
    const blocking = results.filter((_result, index) => effectOf(behaviors[index], [results[index].kind])
        === 'blocking')
    const rest = results.filter((result) => ! blocking.includes(result))

    if (blocking.length === 0 || rest.length === 0) {
        return null
    }

    const quick = combine(rest.map((result) => behaviorOf(result.kind, target)))
    const hint = hintsFor(quick, target, rest.map((result) => result.kind))

    return `Split the statement so the quick changes do not wait for the copy:\nALTER TABLE ${quote(tableName)} `
        + `${[...new Set(rest.map((result) => result.clause))].join(', ')}${hint === '' ? '' : `, ${hint}`};\n`
        + `ALTER TABLE ${quote(tableName)} ${[...new Set(blocking.map((result) => result.clause))].join(', ')};`
}

const copyAlternatives = (target: ServerTarget, table: TableModel | null): string => {
    const big = table !== null && (table.sizeBytes ?? 0) >= 1024 ** 3

    return `No ALGORITHM avoids the copy on ${target.label}. Run it when writes can wait, or `
        + `${big ? 'use an online schema change tool (gh-ost or pt-online-schema-change)' : 'expand and contract: '
            + 'add a new column, fill it in batches, switch the code, drop the old one'}.`
}

const analyzeAlter = async (
    context: Context,
    statement: SourceStatement,
    tableName: string,
    clauseTokens: Token[][],
    initialHints: Hints,
): Promise<StatementReport> => {
    const { target } = context.options
    const table = await lookupTable(context, tableName)
    const sizeBefore = describeTable(table)
    const hints: Hints = {
        ...initialHints,
    }
    const results: ClauseResult[] = []

    for (const clause of clauseTokens) {
        results.push(...await alterClause(context, clause, table, tableName, hints))
    }

    if (results.some((result) => result.kind === 'add-primary-key')) {
        results.splice(0, results.length, ...results.filter((result) => result.kind !== 'drop-primary-key'))
    }

    const operations: Operation[] = results.map((result) => ({
        kind: result.kind,
        clause: result.clause,
        ...behaviorOf(result.kind, target),
    }))
    const kinds = results.map((result) => result.kind)
    const behavior = combine(operations)
    const effect = results.length === 0 ? 'none' : effectOf(behavior, kinds)
    const estimateSeconds = estimate(effect, behavior.algorithm === 'copy', table)
    const findings = results.flatMap((result) => result.findings)
    const hint = hintsFor(behavior, target, kinds)
    const saferSql = hint === '' ? null : `${withoutHints(statement.sql)}, ${hint};`
    const refusedAlgorithm = hints.algorithm !== null && ! algorithmAllowed(behavior, hints.algorithm)
    const refusedLock = hints.lock !== null && (! lockAllowed(behavior, hints.lock) || (target.flavor === 'mysql'
        && hints.algorithm === 'instant' && hints.lock !== 'default'))

    if (refusedAlgorithm || refusedLock) {
        findings.unshift(finding('refused-hint', 'error', `${target.label} refuses `
            + `${refusedAlgorithm
                ? `ALGORITHM=${hints.algorithm?.toUpperCase()}`
                : `LOCK=${hints.lock?.toUpperCase()}`} `
            + `for this change, so the statement fails: it needs ALGORITHM=${behavior.algorithm.toUpperCase()}`
            + `${behavior.lock === 'none' ? '' : ` with LOCK=${behavior.lock.toUpperCase()}`}.`,
        behavior.algorithm === 'copy'
            ? splitAdvice(tableName, results, target) ?? copyAlternatives(target, table)
            : `Ask for what the server can do:\n${withoutHints(statement.sql)}, ${hintsFor(behavior, target, kinds)};`))
    }

    const createdHere = table?.createdHere === true
    const small = createdHere || (table?.rows !== null && table?.rows !== undefined && table.rows < smallRows)

    if (effect === 'blocking' && ! small) {
        const severity: Severity = estimateSeconds === null
            ? 'warning'
            : estimateSeconds >= 10 ? 'error' : estimateSeconds >= 1 ? 'warning' : 'info'
        const what = behavior.algorithm === 'copy'
            ? 'copies the whole table and blocks writes until it finishes'
            : `rebuilds the table with LOCK=${behavior.lock.toUpperCase()}, so writes wait until it finishes`
        const blockers = [...new Set(results.filter((result) => effectOf(behaviorOf(result.kind, target),
            [result.kind]) === 'blocking').map((result) => result.clause))]
        findings.unshift(finding('blocking-copy', severity, `On ${target.label} this ${what} (${blockers.join('; ')}); `
            + `${sizeBefore}${estimateSeconds === null ? '' : `, estimated ${seconds(estimateSeconds)}`}.`,
        splitAdvice(tableName, results, target) ?? copyAlternatives(target, table)))
    }

    if (effect === 'rebuild' && ! small && estimateSeconds !== null && estimateSeconds >= 60) {
        findings.unshift(finding('table-rebuild', hints.algorithm === null ? 'warning' : 'info', 'On '
            + `${target.label} this ${behavior.algorithm === 'copy' ? 'copies the table while writes go on'
                : 'rebuilds the table in place; writes go on'}, but it takes `
            + `${seconds(estimateSeconds)}, needs free disk space about the size of the table `
            + `(${megabytes(table?.sizeBytes ?? 0)}), replicas apply it only afterwards and lag by the same time, `
            + 'and a short exclusive lock is taken at the start and the end.', saferSql === null
            ? null
            : `Keep the server from falling back to ${behavior.algorithm === 'copy' ? 'a locked' : 'a'} copy:\n`
                + saferSql))
    }

    if (effect === 'in-place' && ! small && estimateSeconds !== null && estimateSeconds >= 60) {
        findings.unshift(finding('table-rebuild', 'info', `On ${target.label} the index is built in place while `
            + `writes go on; it takes ${seconds(estimateSeconds)} and replicas lag by the same time.`, saferSql))
    }

    const repeated = (context.altered.get(tableName) ?? 0) + (effect === 'rebuild' || effect === 'blocking' ? 1 : 0)
    context.altered.set(tableName, repeated)

    if (repeated === 2 && ! small) {
        findings.push(finding('repeated-alter', 'warning', `${quote(tableName)} is rebuilt or copied more than once `
            + 'in this migration; every pass goes through the whole table again.', 'Merge the changes of the table '
            + 'into one ALTER TABLE with clauses separated by commas.'))
    }

    if (saferSql !== null && effect !== 'none' && ! findings.some((item) => item.safer !== null && item.rule
        !== 'not-null-without-default') && hints.algorithm === null && ! small) {
        findings.push(finding('missing-hint', 'info', 'Without ALGORITHM the server silently falls back to a copy if '
            + 'it cannot do the change the cheap way (another server version, different row format).', saferSql))
    }

    return {
        file: statement.file,
        line: statement.line,
        sql: statement.sql,
        table: tableName,
        tableBytes: table?.sizeBytes ?? null,
        tableRows: table?.rows ?? null,
        effect,
        algorithm: results.length === 0 ? null : behavior.algorithm,
        lock: results.length === 0 ? null : behavior.lock,
        estimateSeconds: estimateSeconds === null ? null : Math.round(estimateSeconds * 10) / 10,
        operations,
        findings,
    }
}

const plain = (statement: SourceStatement, table: string | null, findings: Finding[] = []): StatementReport => ({
    file: statement.file,
    line: statement.line,
    sql: statement.sql,
    table,
    tableBytes: null,
    tableRows: null,
    effect: 'none',
    algorithm: null,
    lock: null,
    estimateSeconds: null,
    operations: [],
    findings,
})

const hintsIn = (tokens: Token[]): Hints => {
    const hints: Hints = {
        algorithm: null,
        lock: null,
    }

    for (const [index, token] of tokens.entries()) {
        if (token.value === 'algorithm' || token.value === 'lock') {
            hints[token.value] = tokens[tokens[index + 1]?.value === '=' ? index + 2 : index + 1]?.value ?? null
        }
    }

    return hints
}

const analyzeStatement = async (context: Context, statement: SourceStatement): Promise<StatementReport> => {
    const tokens = tokenize(statement.sql)
    const word = (at: number): string => tokens[at]?.kind === 'word' ? tokens[at].value : ''
    const first = word(0)
    const noHints: Hints = {
        algorithm: null,
        lock: null,
    }

    if (first === 'alter' && word(skipWords(tokens, 1, ['online', 'ignore'])) === 'table') {
        let at = skipWords(tokens, skipWords(tokens, 1, ['online', 'ignore']) + 1, ['if', 'exists'])
        const { name, end } = tableNameAt(tokens, at)
        at = end

        if (word(at) === 'wait') {
            at += 2
        } else if (word(at) === 'nowait') {
            at++
        }

        return analyzeAlter(context, statement, name, splitTopLevel(tokens.slice(at)), noHints)
    }

    if (first === 'create' && ['index', 'unique', 'fulltext', 'spatial'].includes(word(skipWords(tokens, 1,
        ['or', 'replace', 'online'])))) {
        const on = tokens.findIndex((token) => token.value === 'on')

        if (on !== -1) {
            const { name, end } = tableNameAt(tokens, on + 1)
            const start = skipWords(tokens, 1, ['or', 'replace', 'online'])
            const indexName = columnNameOf(tokens[skipWords(tokens, start, ['unique', 'fulltext', 'spatial', 'index',
                'if', 'not', 'exists'])])
            const kindWord = word(start) === 'index' ? 'index' : word(start)
            const close = tokens.findIndex((token, index) => index > end && token.value === ')')
            const clause: Token[] = [
                {
                    kind: 'word',
                    text: 'ADD',
                    value: 'add',
                },
                ...kindWord === 'index' ? [] : [tokens[start]],
                {
                    kind: 'word',
                    text: 'INDEX',
                    value: 'index',
                },
                tokens[on - 1],
                ...tokens.slice(end, close + 1),
            ]

            return analyzeAlter(context, statement, name, indexName === '' ? [] : [clause],
                hintsIn(tokens.slice(close + 1)))
        }
    }

    if (first === 'drop' && word(1) === 'index') {
        const on = tokens.findIndex((token) => token.value === 'on')

        if (on !== -1) {
            const { name, end } = tableNameAt(tokens, on + 1)
            const clause = tokens.slice(0, on)

            return analyzeAlter(context, statement, name, [clause], hintsIn(tokens.slice(end)))
        }
    }

    if (first === 'create' && word(skipWords(tokens, 1, ['or', 'replace', 'temporary'])) === 'table') {
        const start = skipWords(tokens, skipWords(tokens, 1, ['or', 'replace', 'temporary']) + 1, ['if', 'not',
            'exists'])
        const { name, end } = tableNameAt(tokens, start)
        const likeAt = word(end) === 'like' ? end + 1 : tokens[end]?.value === '(' && word(end + 1) === 'like'
            ? end + 2
            : -1

        const existing = await lookupTable(context, name)

        if (existing !== null && ! existing.createdHere) {
            return plain(statement, name)
        }

        if (likeAt !== -1) {
            const source = await lookupTable(context, tableNameAt(tokens, likeAt).name)
            context.tables.set(name, source === null ? null : {
                ...structuredClone(source),
                name,
                sizeBytes: 0,
                rows: 0,
                createdHere: true,
            })
        } else {
            context.tables.set(name, createdTable(name, statement.sql))
        }

        context.createdIn.set(name, statement.file)

        return plain(statement, name)
    }

    if (first === 'drop' && word(skipWords(tokens, 1, ['temporary'])) === 'table') {
        const start = skipWords(tokens, skipWords(tokens, 1, ['temporary']) + 1, ['if', 'exists'])
        const names = splitTopLevel(tokens.slice(start)).map((part) => tableNameAt(part, 0).name)
        const existing: string[] = []

        for (const name of names) {
            const table = await lookupTable(context, name)

            if (table?.createdHere !== true) {
                existing.push(name)
            }

            context.tables.set(name, null)
        }

        return plain(statement, names[0] ?? null, existing.length === 0 ? [] : [finding('drop-table', 'warning',
            `Dropping ${existing.map(quote).join(', ')} deletes the data for good, and the running application fails `
                + 'on every query of the table until the new code is deployed.', 'Deploy code that no longer uses the '
                + 'table first and keep a backup (save a Strata state). Renaming it out of the way first lets you '
                + 'undo the step quickly.')])
    }

    if (first === 'truncate') {
        const { name } = tableNameAt(tokens, skipWords(tokens, 1, ['table']))
        const table = await lookupTable(context, name)

        return plain(statement, name, table?.createdHere === true ? [] : [finding('drop-table', 'warning',
            `TRUNCATE deletes every row of ${quote(name)} for good and cannot be rolled back.`, 'Keep a backup (save a '
                + 'Strata state) before running it.')])
    }

    if (first === 'rename' && word(1) === 'table') {
        const pairs = splitTopLevel(tokens.slice(2))
        const findings: Finding[] = []

        for (const pair of pairs) {
            const from = tableNameAt(pair, 0)
            const to = tableNameAt(pair, skipWords(pair, from.end, ['to']))
            const table = await lookupTable(context, from.name)
            context.tables.set(to.name, table === null ? null : {
                ...table,
                name: to.name,
            })
            context.tables.set(from.name, null)

            if (table?.createdHere !== true) {
                findings.push(renameFinding(`table ${quote(from.name)} to ${quote(to.name)}`))
            }
        }

        return {
            ...plain(statement, tableNameAt(tokens, 2).name, findings),
            effect: 'instant',
            algorithm: 'instant',
            lock: 'exclusive',
            operations: [{
                kind: 'rename-table',
                clause: join(tokens.slice(2)),
                ...behaviorOf('rename-table', context.options.target),
            }],
        }
    }

    if (first === 'optimize') {
        const { name } = tableNameAt(tokens, skipWords(tokens, 1, ['no_write_to_binlog', 'local', 'table']))

        return analyzeAlter(context, statement, name, [[{
            kind: 'word',
            text: 'FORCE',
            value: 'force',
        }]], noHints)
    }

    if (first === 'set') {
        const text = tokens.map((token) => token.value).join(' ')
        const match = /foreign_key_checks\s*=\s*(\S+)/.exec(text)

        if (match !== null) {
            context.foreignKeyChecks = ! ['0', 'off', 'false'].includes(match[1])
        }

        return plain(statement, null)
    }

    if (first === 'update' || first === 'delete') {
        const start = first === 'update'
            ? skipWords(tokens, 1, ['low_priority', 'ignore'])
            : skipWords(tokens, skipWords(tokens, 1, ['low_priority', 'quick', 'ignore']) + 1, [])
        const { name } = tableNameAt(tokens, start)
        const table = await lookupTable(context, name)
        const hasWhere = tokens.some((token) => token.value === 'where')
        const hasLimit = tokens.some((token) => token.value === 'limit' || token.value === 'between')
        const rows = table?.rows ?? null
        const large = rows !== null && rows >= batchRows && table?.createdHere !== true
        const filled = /\bset\s+[`"]?(\w+)[`"]?\s*=[\s\S]*\bwhere\s+[`"]?(\w+)[`"]?\s+is\s+null\b/i.exec(statement.sql)

        if (first === 'update' && filled !== null && filled[1].toLowerCase() === filled[2].toLowerCase()) {
            context.filled.add(`${name}.${filled[1]}`.toLowerCase())
        }

        return plain(statement, name, ! hasLimit && (large || (! hasWhere && table?.createdHere !== true))
            ? [finding('unbatched-dml', large ? 'warning' : 'info', `${first.toUpperCase()} `
                + `${hasWhere ? '' : 'without WHERE '}changes ${rows === null ? 'an unknown number of' : 'up to '
                    + `${rows.toLocaleString('en')}`} rows of ${quote(name)} in one transaction; it holds row locks to `
                + 'the end, grows the undo log and makes replicas lag.', 'Change the rows in batches, for example:\n'
                + `${withoutHints(statement.sql)} LIMIT 10000; -- repeat until no row changes`)]
            : [])
    }

    return plain(statement, null)
}

const allowPattern = /(?:--|#|\/\*)\s*strata:allow\s+([a-z-]+(?:\s*,\s*[a-z-]+)*)/gi

const allowedRules = (sql: string): Set<string> => new Set([...sql.matchAll(allowPattern)]
    .flatMap((match) => match[1].split(',').map((rule) => rule.trim().toLowerCase())))

export const analyzeMigration = async (
    statements: SourceStatement[],
    options: AnalyzeOptions,
): Promise<MigrationReport> => {
    const context: Context = {
        options,
        tables: new Map(),
        foreignKeyChecks: true,
        altered: new Map(),
        filled: new Set(),
        createdIn: new Map(),
        file: null,
    }
    const reports: StatementReport[] = []

    for (const statement of statements) {
        context.file = statement.file
        const report = await analyzeStatement(context, statement)
        const allowed = allowedRules(statement.sql)
        reports.push({
            ...report,
            findings: report.findings.map((item) => allowed.has(item.rule) && item.severity !== 'info'
                ? {
                    ...item,
                    severity: 'info',
                    detail: `Allowed by a strata:allow comment. ${item.detail}`,
                }
                : item),
        })
    }

    const counts: Record<Severity, number> = {
        error: 0,
        warning: 0,
        info: 0,
    }

    for (const item of reports.flatMap((report) => report.findings)) {
        counts[item.severity]++
    }

    return {
        target: {
            ...options.target,
            source: options.source,
        },
        database: options.database,
        statements: reports,
        counts,
    }
}
