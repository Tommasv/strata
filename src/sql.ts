export const quoteIdentifier = (name: string): string => `\`${name.replaceAll('`', '``')}\``

export const qualified = (database: string, table: string): string =>
    `${quoteIdentifier(database)}.${quoteIdentifier(table)}`

export const splitStatements = (source: string): string[] => {
    const statements: string[] = []
    let current = ''
    let index = 0

    while (index < source.length) {
        const char = source[index]
        const next = source[index + 1]

        if (char === '\'' || char === '"' || char === '`') {
            let end = index + 1

            while (end < source.length) {
                if (source[end] === '\\' && char !== '`') {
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

            current += source.slice(index, end + 1)
            index = end + 1
            continue
        }

        if ((char === '-' && next === '-') || char === '#') {
            const end = source.indexOf('\n', index)
            const stop = end === -1 ? source.length : end
            current += source.slice(index, stop)
            index = stop
            continue
        }

        if (char === '/' && next === '*') {
            const end = source.indexOf('*/', index + 2)
            const stop = end === -1 ? source.length : end + 2
            current += source.slice(index, stop)
            index = stop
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

    return statements.map((statement) => statement.trim()).filter((statement) => stripComments(statement) !== '')
}

export const stripComments = (statement: string): string => statement
    .replace(/\/\*(?!!)[\s\S]*?\*\//g, ' ')
    .replace(/(^|\n)\s*(--[^\n]*|#[^\n]*)/g, '$1')
    .trim()

const readKeywords = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH', 'VALUES', 'TABLE'])

export const firstKeyword = (statement: string): string => {
    const match = /^[\s(]*([a-z]+)/i.exec(stripComments(statement))

    return match ? match[1].toUpperCase() : ''
}

export const isReadStatement = (statement: string): boolean => {
    const clean = stripComments(statement)
    const keyword = firstKeyword(clean)

    if (/\binto\s+(outfile|dumpfile)\b/i.test(clean) || /\bfor\s+update\b/i.test(clean)) {
        return false
    }

    if (keyword === 'ANALYZE') {
        return /^analyze\s+(format\s*=\s*json\s+)?select\b/i.test(clean)
    }

    if (keyword === 'WITH') {
        return ! /\b(insert|update|delete|replace)\b/i.test(clean.replace(/'(?:[^'\\]|\\.)*'/g, ''))
    }

    return readKeywords.has(keyword)
}
