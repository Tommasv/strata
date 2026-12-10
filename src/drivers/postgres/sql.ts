export type TableName = {
    schema: string
    table: string
}

export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`

export const qualify = (name: TableName): string => `${quote(name.schema)}.${quote(name.table)}`

export const defaultSchema = 'public'

export const displayName = (schema: string, table: string): string =>
    schema === defaultSchema ? table : `${schema}.${table}`

export const userSchemas = (column: string): string => `${column} NOT IN ('pg_catalog', 'information_schema')
    AND ${column} NOT LIKE 'pg\\_toast%' AND ${column} NOT LIKE 'pg\\_temp\\_%'`

export const literal = (value: unknown): string => {
    if (value === null || value === undefined) {
        return 'NULL'
    }

    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value)
    }

    if (typeof value === 'boolean') {
        return value ? 'TRUE' : 'FALSE'
    }

    if (Buffer.isBuffer(value)) {
        return `'\\x${value.toString('hex')}'::bytea`
    }

    if (Array.isArray(value)) {
        return `ARRAY[${value.map(literal).join(', ')}]`
    }

    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)

    return `'${text.replaceAll('\'', '\'\'')}'`
}

export const formatSql = (sql: string, values: unknown[]): string =>
    sql.replace(/\$(\d+)/g, (match, index: string) => Number(index) <= values.length
        ? literal(values[Number(index) - 1])
        : match)

export class Placeholders {
    readonly values: unknown[] = []

    add(value: unknown): string {
        this.values.push(value)

        return `$${this.values.length}`
    }
}

const dollarTag = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/

const identifierChar = /[\w$\u0080-\uffff]/

export const splitPostgresStatements = (source: string): string[] => {
    const statements: string[] = []
    let current = ''
    let index = 0

    const take = (end: number) => {
        current += source.slice(index, end)
        index = end
    }

    while (index < source.length) {
        const char = source[index]
        const next = source[index + 1]

        if (char === '\'' || char === '"') {
            const escapes = char === '\'' && /[eE]/.test(source[index - 1] ?? '')
                && ! identifierChar.test(source[index - 2] ?? '')
            let end = index + 1

            while (end < source.length) {
                if (escapes && source[end] === '\\') {
                    end += 2
                    continue
                }

                if (source[end] === char) {
                    if (source[end + 1] === char) {
                        end += 2
                        continue
                    }

                    break
                }

                end++
            }

            take(Math.min(end + 1, source.length))
            continue
        }

        if (char === '$') {
            const tag = dollarTag.exec(source.slice(index))

            if (tag !== null && ! identifierChar.test(source[index - 1] ?? '')) {
                const close = source.indexOf(tag[0], index + tag[0].length)
                take(close === -1 ? source.length : close + tag[0].length)
                continue
            }
        }

        if (char === '-' && next === '-') {
            const end = source.indexOf('\n', index)
            take(end === -1 ? source.length : end)
            continue
        }

        if (char === '/' && next === '*') {
            let depth = 0
            let end = index

            while (end < source.length) {
                if (source[end] === '/' && source[end + 1] === '*') {
                    depth++
                    end += 2
                    continue
                }

                if (source[end] === '*' && source[end + 1] === '/') {
                    depth--
                    end += 2

                    if (depth === 0) {
                        break
                    }

                    continue
                }

                end++
            }

            take(end)
            continue
        }

        if (char === ';') {
            statements.push(current)
            current = ''
            index++
            continue
        }

        current += char
        index++
    }

    statements.push(current)

    return statements.map((statement) => statement.trim())
        .filter((statement) => stripPostgresComments(statement) !== '')
}

export const stripPostgresComments = (statement: string): string => statement
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|\n)\s*--[^\n]*/g, '$1')
    .trim()
