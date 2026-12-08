import {
    columnSource,
    isUniqueColumn,
    ruleExpression,
    sampleKey,
    sampleLimit,
    sampleScan,
    smallOutputRules,
    textTypes,
    withUniqueSuffix,
    type AnonymizedColumnReport,
    type AnonymizeResult,
    type AnonymizeRule,
    type ColumnSamples,
    type SourcedRule,
    type SqlDialect,
} from '../anonymize.js'
import type { Column } from '../types.js'
import { inTransaction, select, withConnection, type PgClient } from './client.js'
import { resolveTable } from './introspect.js'
import { qualify, quote } from './sql.js'

const literal = (value: string): string => `'${value.replaceAll('\'', '\'\'')}'`

export const postgresDialect: SqlDialect = {
    hash: (expression, salt) => `md5(${literal(salt)} || (${expression})::text)`,
    hexNumber: (hash, start, length) =>
        `('x' || lpad(substr(${hash}, ${start + 1}, ${length}), 16, '0'))::bit(64)::bigint`,
    pick: (index, values) => `(ARRAY[${values.map(literal).join(', ')}])[1 + ${index}]`,
    concat: (parts) => parts.map((part) => `(${part})::text`).join(' || '),
    left: (expression, length) => `left((${expression})::text, ${length})`,
    pad: (expression, length) => `lpad((${expression})::text, ${length}, '0')`,
    lower: (expression) => `lower(${expression})`,
    phoneDigits: (expression) => `regexp_replace(regexp_replace((${expression})::text, '[^0-9]', '', 'g'),
        '^(00)?420(?=[0-9]{9}$)', '')`,
    hexOf: (expression, salt, length) => `left(encode(sha512(convert_to(${literal(salt)} || (${expression})::text,
        'UTF8')), 'hex') || encode(sha512(convert_to(${literal(`${salt}2`)} || (${expression})::text, 'UTF8')),
        'hex'), ${length})`,
    charLength: (expression) => `char_length((${expression})::text)`,
    date: (days) => `DATE '1970-01-01' + (${days})::int`,
    text: literal,
    int: (expression) => `(${expression})::int`,
}

const maxLength = (column: Column): number | null => {
    const match = /^(?:character varying|character|varchar|char|bpchar)\((\d+)\)$/.exec(column.columnType)

    return match === null ? null : Number(match[1])
}

const filled = (column: Column): string => {
    const name = quote(column.name)

    return textTypes.has(column.dataType) ? `${name} IS NOT NULL AND ${name} <> ''` : `${name} IS NOT NULL`
}

export const assignment = (column: Column, rule: AnonymizeRule, salt: string): {
    sql: string
    uniqueSuffix: boolean
} => {
    const name = quote(column.name)
    const length = maxLength(column)
    const base = ruleExpression(postgresDialect, rule, {
        maxChars: length,
    }, salt, columnSource(postgresDialect, rule, name))
    const uniqueSuffix = isUniqueColumn(column) && smallOutputRules.has(rule)
    const expression = uniqueSuffix ? withUniqueSuffix(postgresDialect, base, salt, name) : base
    const limited = length === null ? `(${expression})` : `left(${expression}, ${length})`

    return {
        sql: `${name} = CASE WHEN ${filled(column)} THEN ${limited}::${column.columnType} ELSE ${name} END`,
        uniqueSuffix,
    }
}

export const applyRules = async (
    client: PgClient,
    database: string,
    rules: SourcedRule[],
    columns: Map<string, Column[]>,
    salt: string,
    progress: (table: string, done: number, total: number) => void,
): Promise<AnonymizeResult> => {
    const byTable = new Map<string, SourcedRule[]>()

    for (const rule of rules) {
        byTable.set(rule.table, [...byTable.get(rule.table) ?? [], rule])
    }

    const result: AnonymizeResult = {
        columns: [],
        tables: [],
    }

    try {
        await withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
            let done = 0

            for (const [table, tableRules] of byTable) {
                progress(table, done, byTable.size)
                const name = qualify(await resolveTable(client, database, table))
                const resolved = tableRules.map((rule) => {
                    const column = (columns.get(table) ?? []).find((item) => item.name === rule.column)

                    if (column === undefined || column.generated) {
                        throw new Error(`Unknown column ${table}.${rule.column}`)
                    }

                    return {
                        rule,
                        column,
                        assignment: assignment(column, rule.rule, salt),
                    }
                })
                const counts = (await connection.query(`SELECT ${resolved.map((item, index) =>
                    `count(*) FILTER (WHERE ${filled(item.column)}) AS c${index}`).join(', ')} FROM ${name}`))
                    .rows[0] as Record<string, unknown>
                const updated = await connection.query(`UPDATE ${name} SET ${resolved.map((item) =>
                    item.assignment.sql).join(', ')}`)
                result.tables.push({
                    table,
                    rows: updated.rowCount ?? 0,
                })
                resolved.forEach((item, index) => result.columns.push({
                    table,
                    column: item.column.name,
                    rule: item.rule.rule,
                    source: item.rule.source,
                    values: Number(counts[`c${index}`] ?? 0),
                    uniqueSuffix: item.assignment.uniqueSuffix,
                } satisfies AnonymizedColumnReport))
                done++
            }
        }))
    } finally {
        await client.release(database)
    }

    return result
}

export const sampleColumns = async (
    client: PgClient,
    database: string,
    tables: Map<string, string[]>,
): Promise<ColumnSamples> => {
    const samples: ColumnSamples = new Map()

    try {
        for (const [table, names] of tables) {
            const name = qualify(await resolveTable(client, database, table))

            for (const column of names) {
                const rows = await select<{
                    v: string
                }>(client.pool(database), `SELECT v::text AS v FROM (SELECT ${quote(column)} AS v FROM ${name}
                    LIMIT ${sampleScan}) s WHERE v IS NOT NULL AND v::text <> '' LIMIT ${sampleLimit}`)
                samples.set(sampleKey(table, column), rows.map((row) => String(row.v).slice(0, 500)))
            }
        }
    } finally {
        await client.release(database)
    }

    return samples
}
