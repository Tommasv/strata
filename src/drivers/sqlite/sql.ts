import { splitPostgresStatements, stripPostgresComments } from '../postgres/sql.js'

export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`

export const literal = (value: unknown): string => {
    if (value === null || value === undefined) {
        return 'NULL'
    }

    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value)
    }

    if (typeof value === 'boolean') {
        return value ? '1' : '0'
    }

    if (Buffer.isBuffer(value)) {
        return `X'${value.toString('hex')}'`
    }

    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)

    return `'${text.replaceAll('\'', '\'\'')}'`
}

export const formatSql = (sql: string, values: unknown[]): string => {
    let index = 0

    return sql.replace(/'(?:[^']|'')*'|\?/g, (match) => match === '?' && index < values.length
        ? literal(values[index++])
        : match)
}

const triggerStart = /^create\s+(temp\w*\s+)?trigger\b/i

export const splitSqliteStatements = (source: string): string[] => {
    const statements: string[] = []
    let trigger: string[] | null = null

    for (const piece of splitPostgresStatements(source)) {
        if (trigger !== null) {
            trigger.push(piece)

            if (/^end$/i.test(stripPostgresComments(piece))) {
                statements.push(trigger.join(';\n'))
                trigger = null
            }

            continue
        }

        if (triggerStart.test(stripPostgresComments(piece)) && /\bbegin\b/i.test(piece)
            && ! /\bend$/i.test(stripPostgresComments(piece))) {
            trigger = [piece]
            continue
        }

        statements.push(piece)
    }

    if (trigger !== null) {
        statements.push(trigger.join(';\n'))
    }

    return statements
}

export { stripPostgresComments as stripSqliteComments }
