import { codeOf, splitStatements, type Dialect } from '../sql.js'
import { InvalidRequestError, NotFoundError } from './errors.js'
import { splitPostgresStatements } from './postgres/sql.js'
import { splitSqliteStatements } from './sqlite/sql.js'
import type { DbObject, ObjectChange, ObjectKind, ObjectPlan } from './types.js'

export type ObjectRules = {
    dialect: Dialect
    kinds: ObjectKind[]
    replaceable: ObjectKind[]
    schema?: string
}

const createPattern = new RegExp('^create\\s+(?:or\\s+replace\\s+)?(?:(?:algorithm\\s*=\\s*\\w+|definer\\s*=\\s*\\S+'
    + '|sql\\s+security\\s+\\w+|temp(?:orary)?|materialized|recursive|constraint|aggregate)\\s+)*'
    + '(view|trigger|procedure|function|event)\\b', 'i')

const codeFor = (sql: string, dialect: Dialect): string => codeOf(sql, dialect, {
    backslashEscapes: dialect === 'mariadb',
    identifiers: 'mask',
})

export const objectKindOf = (sql: string, dialect: Dialect = 'mariadb'): ObjectKind | null => {
    const match = createPattern.exec(codeFor(sql, dialect))

    return match === null ? null : match[1].toLowerCase() as ObjectKind
}

const leadingComment = (sql: string, dialect: Dialect): number => {
    if (sql.startsWith('--') && (dialect !== 'mariadb' || /^--(\s|$)/.test(sql)) || (dialect === 'mariadb'
        && sql.startsWith('#'))) {
        const end = sql.indexOf('\n')

        return end === -1 ? sql.length : end + 1
    }

    if (sql.startsWith('/*') && ! (dialect === 'mariadb' && /^\/\*M?!/.test(sql))) {
        const end = sql.indexOf('*/', 2)

        return end === -1 ? sql.length : end + 2
    }

    return 0
}

const withoutLeadingComments = (sql: string, dialect: Dialect): string => {
    let text = sql.trim()
    let cut = leadingComment(text, dialect)

    while (cut > 0) {
        text = text.slice(cut).trim()
        cut = leadingComment(text, dialect)
    }

    return text
}

const delimiterLine = /^\s*delimiter\s+(\S+)\s*$/i

const mariadbStatements = (sql: string): string[] => {
    const lines = sql.split('\n')

    if (! lines.some((line) => delimiterLine.test(line))) {
        return [sql]
    }

    const statements: string[] = []
    let delimiter = ';'
    let current: string[] = []

    const flush = () => {
        const text = current.join('\n')
        statements.push(...delimiter === ';' ? splitStatements(text) : [text])
        current = []
    }

    for (const line of lines) {
        const directive = delimiterLine.exec(line)

        if (directive !== null) {
            flush()
            delimiter = directive[1]
            continue
        }

        if (delimiter !== ';' && line.trimEnd().endsWith(delimiter)) {
            current.push(line.trimEnd().slice(0, -delimiter.length))
            flush()
            continue
        }

        current.push(line)
    }

    flush()

    return statements
}

const refused = (kind: ObjectKind): InvalidRequestError =>
    new InvalidRequestError(`Write a single CREATE ${kind.toUpperCase()} statement`)

const onlyStatement = (sql: string, kind: ObjectKind, dialect: Dialect): string => {
    if (dialect !== 'mariadb') {
        if ((dialect === 'postgres' ? splitPostgresStatements : splitSqliteStatements)(sql).length !== 1) {
            throw refused(kind)
        }

        return sql
    }

    const statements = mariadbStatements(sql).filter((statement) => codeFor(statement, 'mariadb') !== '')

    if (statements.length !== 1 || (splitStatements(statements[0]).length > 1
        && ! /\bbegin\b/i.test(codeFor(statements[0], 'mariadb')))) {
        throw refused(kind)
    }

    return statements[0]
}

const singleStatement = (sql: string, kind: ObjectKind, dialect: Dialect): string => {
    const statement = onlyStatement(sql, kind, dialect)
    const pieces = dialect === 'mariadb' ? splitStatements(statement) : splitPostgresStatements(statement)
    const last = pieces.at(-1) ?? ''

    return withoutLeadingComments(statement.slice(0, statement.lastIndexOf(last) + last.length), dialect)
}

const definition = (kind: ObjectKind, sql: string, dialect: Dialect): string => {
    const statement = singleStatement(sql, kind, dialect)

    if (objectKindOf(statement, dialect) !== kind) {
        throw refused(kind)
    }

    return statement
}

const keywordCase = /\b(insert|update|delete|truncate|or|of)\b/gi

export const triggerTiming = (sql: string): string => {
    const match = /\b(BEFORE|AFTER|INSTEAD OF)\s+(.+?)\s+ON\s/is.exec(sql)

    if (match === null) {
        return ''
    }

    const events = match[2].replace(/\s+/g, ' ').replace(keywordCase, (word) => word.toUpperCase())

    return `${match[1].toUpperCase()} ${events}`
}

const identifier: Record<Dialect, string> = {
    mariadb: '`(?:[^`]|``)*`|[\\w$\\u0080-\\uffff]+',
    postgres: '"(?:[^"]|"")*"|[\\w$\\u0080-\\uffff]+',
    sqlite: '"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]*\\]|[\\w$\\u0080-\\uffff]+',
}

const nameOf = (raw: string, dialect: Dialect): string => {
    if (/^["`]/.test(raw)) {
        return raw.slice(1, -1).replaceAll(raw[0] + raw[0], raw[0])
    }

    if (raw.startsWith('[')) {
        return raw.slice(1, -1)
    }

    return dialect === 'postgres' ? raw.toLowerCase() : raw
}

type Target = {
    schema: string | null
    name: string
}

const qualifiedName = (dialect: Dialect): string => `(${identifier[dialect]})(?:\\s*\\.\\s*(${identifier[dialect]}))?`

const targetFrom = (match: RegExpExecArray, offset: number, dialect: Dialect): Target => match[offset + 1] === undefined
    ? {
        schema: null,
        name: nameOf(match[offset], dialect),
    }
    : {
        schema: nameOf(match[offset], dialect),
        name: nameOf(match[offset + 1], dialect),
    }

const targetsOf = (kind: ObjectKind, statement: string, dialect: Dialect): {
    object: Target
    table: Target | null
} | null => {
    const name = qualifiedName(dialect)
    const header = new RegExp(`${createPattern.source.replace('(view|trigger|procedure|function|event)\\b', kind)}`
        + `\\s+(?:if\\s+not\\s+exists\\s+)?${name}`, 'i').exec(statement)

    if (header === null) {
        return null
    }

    const table = kind === 'trigger'
        ? new RegExp(`\\b(?:before|after|instead\\s+of)\\s[\\s\\S]*?\\son\\s+${name}`, 'i')
            .exec(statement.slice(header[0].length))
        : null

    if (kind === 'trigger' && table === null) {
        return null
    }

    return {
        object: targetFrom(header, 1, dialect),
        table: table === null ? null : targetFrom(table, 1, dialect),
    }
}

const sameTarget = (current: DbObject, statement: string, rules: ObjectRules): boolean => {
    const targets = targetsOf(current.kind, statement, rules.dialect)
    const home = rules.dialect === 'postgres' ? current.schema : rules.schema ?? null
    const inHome = (target: Target) => target.schema === null
        ? rules.dialect !== 'postgres' || current.schema === 'public'
        : target.schema === home
    const shown = (target: Target) => rules.dialect === 'postgres' && target.schema !== null
        && target.schema !== 'public'
        ? `${target.schema}.${target.name}`
        : target.name

    if (targets === null || ! inHome(targets.object) || current.name.split('.').at(-1) !== targets.object.name) {
        return false
    }

    if (targets.table === null) {
        return true
    }

    return rules.dialect === 'postgres'
        ? shown({
            schema: targets.table.schema ?? 'public',
            name: targets.table.name,
        }) === current.table
        : inHome(targets.table) && targets.table.name === current.table
}

const orReplace = /^create\s+or\s+replace\s+/i

const replacingStatement = (current: DbObject, statement: string, rules: ObjectRules): string | null => {
    const code = codeFor(statement, rules.dialect)
    const header = new RegExp(`^create\\s+(.*?)\\b${current.kind}\\b\\s*(if\\s+not\\s+exists\\b)?`, 'is').exec(code)

    if (! rules.replaceable.includes(current.kind) || header === null || header[2] !== undefined
        || /\b(materialized|constraint|temp|temporary)\b/i.test(header[1]) || ! /^create\s/i.test(statement)
        || ! sameTarget(current, statement, rules)) {
        return null
    }

    return orReplace.test(statement) ? statement : statement.replace(/^create\s+/i, 'CREATE OR REPLACE ')
}

const plan = (statements: string[], destructive: boolean, extra: Partial<ObjectPlan> = {}): ObjectPlan => ({
    sql: statements.map((statement) => `${statement};`).join('\n'),
    statements,
    destructive,
    restore: null,
    replaced: null,
    fallback: null,
    kind: null,
    key: null,
    ...extra,
})

const inPlace = (current: DbObject, statement: string, replacing: string, rules: ObjectRules): ObjectPlan => {
    if (rules.dialect !== 'postgres') {
        return plan([replacing], false)
    }

    const routine = current.kind === 'function' || current.kind === 'procedure'
    const result = plan([replacing], false, {
        replaced: current.dropSql,
        fallback: [current.dropSql, statement],
        kind: current.kind,
        key: current.key,
    })

    return {
        ...result,
        sql: [
            `${replacing};`,
            ...routine
                ? [`-- With other arguments this creates a new ${current.kind}; the old one is then dropped: `
                    + `${current.dropSql};`]
                : [],
            '-- If it cannot be replaced in place (changed columns or return type), the old one is dropped and '
                + 'created again in the same transaction.',
        ].join('\n'),
    }
}

export const planObjectChange = (objects: DbObject[], change: ObjectChange, rules: ObjectRules): ObjectPlan => {
    if (! rules.kinds.includes(change.kind)) {
        throw new InvalidRequestError(`This database has no ${change.kind}s`)
    }

    if (change.action === 'create') {
        return plan([definition(change.kind, change.sql, rules.dialect)], false)
    }

    const current = objects.find((item) => item.kind === change.kind && item.key === change.key)

    if (current === undefined) {
        throw new NotFoundError(`${change.kind} ${change.key} does not exist`)
    }

    if (change.action === 'drop') {
        return plan([current.dropSql], true)
    }

    const statement = definition(change.kind, change.sql, rules.dialect)
    const replacing = replacingStatement(current, statement, rules)

    if (replacing !== null) {
        return inPlace(current, statement, replacing, rules)
    }

    if (rules.dialect === 'mariadb' && current.sql === null) {
        throw new InvalidRequestError(`The definition of ${current.name} is hidden from this user, so Strata could `
            + `not restore it if the new one failed. Keep its name${current.kind === 'trigger' ? ' and table' : ''} `
            + 'to replace it in place.')
    }

    return plan([current.dropSql, statement.replace(orReplace, 'CREATE ')], false, {
        restore: rules.dialect === 'mariadb' ? current.sql : null,
    })
}
