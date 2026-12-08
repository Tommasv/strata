import type { PoolConnection } from 'mysql2/promise'
import { qualified, quoteIdentifier } from '../../sql.js'
import {
    columnSource,
    isUniqueColumn,
    limitTo,
    mappedRules,
    normalizedValue,
    ruleExpression,
    sampleKey,
    sampleLimit,
    sampleScan,
    textTypes,
    type AnonymizeResult,
    type AnonymizeRule,
    type ColumnSamples,
    type SourcedRule,
    type SqlDialect,
} from '../anonymize.js'
import type { Column } from '../types.js'


const literal = (value: string): string => `'${value.replaceAll('\\', '\\\\').replaceAll('\'', '\'\'')}'`

export const mariadbDialect: SqlDialect = {
    hash: (expression, salt) => `MD5(CONCAT(${literal(salt)}, ${expression}))`,
    hexNumber: (hash, start, length) => `CAST(CONV(SUBSTRING(${hash}, ${start + 1}, ${length}), 16, 10) AS UNSIGNED)`,
    pick: (index, values) => `ELT(1 + ${index}, ${values.map(literal).join(', ')})`,
    concat: (parts) => `CONCAT(${parts.map((part) => `(${part})`).join(', ')})`,
    left: (expression, length) => `LEFT(${expression}, ${length})`,
    pad: (expression, length) => `LPAD(${expression}, ${length}, '0')`,
    lower: (expression) => `LOWER(${expression})`,
    phoneDigits: (expression) => `REGEXP_REPLACE(REGEXP_REPLACE(${expression}, '[^0-9]', ''), '^(00)?420(?=[0-9]{9}$)',
        '')`,
    hexOf: (expression, salt, length) => `LEFT(CONCAT(SHA2(CONCAT(${literal(salt)}, ${expression}), 512),
        SHA2(CONCAT(${literal(`${salt}2`)}, ${expression}), 512)), ${length})`,
    charLength: (expression) => `CHAR_LENGTH(${expression})`,
    date: (days) => `DATE('1970-01-01') + INTERVAL ${days} DAY`,
    text: literal,
    int: (expression) => `CAST(${expression} AS UNSIGNED)`,
}

const bytesPerChar = (column: Column): number => {
    if (column.collation?.startsWith('utf8mb4') === true) {
        return 4
    }

    return column.collation?.startsWith('utf8') === true ? 3 : 1
}

const maxChars = (column: Column): number | null => column.octetLength !== null && textTypes.has(column.dataType)
    ? Math.max(1, Math.floor(column.octetLength / bytesPerChar(column)))
    : null

const filled = (column: Column): string => {
    const name = quoteIdentifier(column.name)

    return textTypes.has(column.dataType) ? `${name} IS NOT NULL AND ${name} <> ''` : `${name} IS NOT NULL`
}

export const anonymizeExpression = (rule: AnonymizeRule, column: Column, salt: string): string => {
    const quoted = quoteIdentifier(column.name)
    const limit = maxChars(column)
    const expression = ruleExpression(mariadbDialect, rule, {
        maxChars: limit,
    }, salt, columnSource(mariadbDialect, rule, quoted))

    return textTypes.has(column.dataType) ? limitTo(mariadbDialect, expression, limit) : expression
}

type ResolvedRule = {
    rule: SourcedRule
    column: Column
}

const mappingRounds = 40

const buildMapping = async (
    connection: PoolConnection,
    database: string,
    rule: AnonymizeRule,
    targets: ResolvedRule[],
    salt: string,
): Promise<string> => {
    const map = `__strata_map_${rule}_${salt.slice(0, 6)}`
    const table = qualified(database, map)
    const limits = targets.map((item) => maxChars(item.column)).filter((limit) => limit !== null)
    const limit = limits.length === 0 ? null : Math.min(...limits)
    await connection.query(`DROP TABLE IF EXISTS ${table}`)
    await connection.query(`CREATE TABLE ${table} (h BINARY(16) PRIMARY KEY, len INT NOT NULL,
        fake VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_520_ci NULL, KEY (fake)) ENGINE=InnoDB`)

    for (const item of targets) {
        const quoted = quoteIdentifier(item.column.name)
        await connection.query(`INSERT INTO ${table} (h, len) SELECT UNHEX(MD5(${normalizedValue(mariadbDialect, rule,
            quoted)})), MAX(CHAR_LENGTH(${quoted})) FROM ${qualified(database, item.rule.table)}
            WHERE ${filled(item.column)}
            GROUP BY 1 ON DUPLICATE KEY UPDATE len = GREATEST(len, VALUES(len))`)
    }

    const fake = (round: number) => limitTo(mariadbDialect, ruleExpression(mariadbDialect, rule, {
        maxChars: limit,
    }, `${salt}${round}`, {
        hashed: 'HEX(h)',
        length: 'len',
    }), limit)
    await connection.query(`UPDATE ${table} SET fake = ${fake(0)}`)

    for (let round = 1; ; round++) {
        const [duplicates] = await connection.query(`SELECT m.h FROM ${table} m JOIN (SELECT fake, MIN(h) AS keep
            FROM ${table} GROUP BY fake HAVING COUNT(*) > 1) d ON d.fake = m.fake AND m.h <> d.keep`)
        const hashes = (duplicates as Array<{
            h: string
        }>).map((row) => row.h)

        if (hashes.length === 0) {
            return map
        }

        if (round > mappingRounds) {
            throw new Error(`${targets[0].rule.table}.${targets[0].column.name} must stay unique, but rule ${rule}`
                + `${limit === null ? '' : ` in ${limit} characters`} does not give enough different values`)
        }

        await connection.query(`UPDATE ${table} SET fake = ${fake(round)} WHERE h IN (?)`, [hashes])
    }
}

const isMapped = (rule: AnonymizeRule, items: ResolvedRule[]): boolean => mappedRules.has(rule)
    && items.some((item) => isUniqueColumn(item.column) && textTypes.has(item.column.dataType))

export const applyRules = async (
    connection: PoolConnection,
    database: string,
    rules: SourcedRule[],
    columns: Map<string, Column[]>,
    salt: string,
    progress: (table: string, done: number, total: number) => void,
): Promise<AnonymizeResult> => {
    const resolved: ResolvedRule[] = rules.map((rule) => {
        const column = (columns.get(rule.table) ?? []).find((item) => item.name === rule.column)

        if (column === undefined || column.generated) {
            throw new Error(`Unknown column ${rule.table}.${rule.column}`)
        }

        return {
            rule,
            column,
        }
    })
    const byRule = new Map<AnonymizeRule, ResolvedRule[]>()

    for (const item of resolved) {
        byRule.set(item.rule.rule, [...byRule.get(item.rule.rule) ?? [], item])
    }

    const maps = new Map<AnonymizeRule, string>()
    const result: AnonymizeResult = {
        columns: [],
        tables: [],
    }

    try {
        for (const [rule, items] of byRule) {
            if (isMapped(rule, items)) {
                maps.set(rule, await buildMapping(connection, database, rule,
                    items.filter((item) => textTypes.has(item.column.dataType)), salt))
            }
        }

        const byTable = new Map<string, ResolvedRule[]>()

        for (const item of resolved) {
            byTable.set(item.rule.table, [...byTable.get(item.rule.table) ?? [], item])
        }

        let done = 0

        for (const [table, items] of byTable) {
            progress(table, done, byTable.size)
            const name = qualified(database, table)
            const [counts] = await connection.query(`SELECT ${items.map((item, index) =>
                `SUM(${filled(item.column)}) AS c${index}`).join(', ')}, SUM(${items.map((item) =>
                `(${filled(item.column)})`).join(' OR ')}) AS touched FROM ${name}`)
            const countRow = (counts as Array<Record<string, unknown>>)[0] ?? {}
            const direct = items.filter((item) => ! maps.has(item.rule.rule) || ! textTypes.has(item.column.dataType))

            if (direct.length > 0) {
                await connection.query(`UPDATE ${name} SET ${direct.map((item) => {
                    const quoted = quoteIdentifier(item.column.name)

                    return `${quoted} = IF(${filled(item.column)}, ${anonymizeExpression(item.rule.rule, item.column,
                        salt)}, ${quoted})`
                }).join(', ')}`)
            }

            for (const item of items.filter((entry) => ! direct.includes(entry))) {
                const quoted = quoteIdentifier(item.column.name)
                await connection.query(`UPDATE ${name} t JOIN ${qualified(database, maps.get(item.rule.rule) ?? '')} m
                    ON m.h = UNHEX(MD5(${normalizedValue(mariadbDialect, item.rule.rule, `t.${quoted}`)}))
                    SET t.${quoted} = m.fake WHERE ${filled(item.column).replaceAll(quoted, `t.${quoted}`)}`)
            }

            result.tables.push({
                table,
                rows: Number(countRow.touched ?? 0),
            })
            items.forEach((item, index) => result.columns.push({
                table,
                column: item.column.name,
                rule: item.rule.rule,
                source: item.rule.source,
                values: Number(countRow[`c${index}`] ?? 0),
                uniqueSuffix: false,
            }))
            done++
        }
    } finally {
        for (const map of maps.values()) {
            await connection.query(`DROP TABLE IF EXISTS ${qualified(database, map)}`)
        }
    }

    return result
}

const sampleText = (value: unknown): string => {
    if (typeof value === 'string') {
        return value
    }

    return Buffer.isBuffer(value) ? value.toString('utf8') : JSON.stringify(value)
}

export const sampleColumns = async (
    connection: PoolConnection,
    database: string,
    tables: Map<string, string[]>,
): Promise<ColumnSamples> => {
    const samples: ColumnSamples = new Map()

    for (const [table, names] of tables) {
        for (const name of names) {
            const column = quoteIdentifier(name)
            const [rows] = await connection.query({
                sql: `SELECT v FROM (SELECT ${column} AS v FROM ${qualified(database, table)} LIMIT ${sampleScan}) s
                    WHERE v IS NOT NULL AND v <> '' LIMIT ${sampleLimit}`,
                rowsAsArray: true,
            })
            samples.set(sampleKey(table, name), (rows as unknown[][]).map(([value]) => sampleText(value).slice(0, 500)))
        }
    }

    return samples
}
