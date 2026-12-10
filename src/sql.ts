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

export type Dialect = 'mariadb' | 'postgres' | 'sqlite'

export type IdentifierMode = 'keep' | 'unquote' | 'mask'

type CodeOptions = {
    backslashEscapes: boolean
    identifiers: IdentifierMode
}

const postgresIdentifierChar = /[\w$\u0080-\uffff]/

const dollarQuote = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/

const quotedEnd = (source: string, start: number, quote: string, backslashEscapes: boolean): number => {
    let end = start + 1

    while (end < source.length) {
        if (backslashEscapes && source[end] === '\\') {
            end += 2
            continue
        }

        if (source[end] === quote) {
            if (source[end + 1] === quote) {
                end += 2
                continue
            }

            return end + 1
        }

        end++
    }

    return source.length
}

const isMariadbDashComment = (source: string, index: number): boolean => source.startsWith('--', index)
    && (index + 2 >= source.length || source.charCodeAt(index + 2) <= 32)

export const codeOf = (statement: string, dialect: Dialect, options: CodeOptions): string => {
    const mariadb = dialect === 'mariadb'
    let code = ''
    let index = 0
    let executable = false

    while (index < statement.length) {
        const char = statement[index]
        const next = statement[index + 1]

        if (char === '\'' || (mariadb && char === '"')) {
            const escapes = options.backslashEscapes || (! mariadb && /[eE]/.test(statement[index - 1] ?? '')
                && ! postgresIdentifierChar.test(statement[index - 2] ?? ''))
            index = quotedEnd(statement, index, char, escapes)
            code += '\'\''
            continue
        }

        if ((mariadb && char === '`') || (! mariadb && char === '"')) {
            const end = quotedEnd(statement, index, char, false)
            const text = {
                keep: () => statement.slice(index, end),
                unquote: () => statement.slice(index + 1, end - 1).replaceAll(char + char, char),
                mask: () => '_',
            }
            code += text[options.identifiers]()
            index = end
            continue
        }

        if (! mariadb && char === '$' && ! postgresIdentifierChar.test(statement[index - 1] ?? '')) {
            const tag = dollarQuote.exec(statement.slice(index))

            if (tag !== null) {
                const close = statement.indexOf(tag[0], index + tag[0].length)
                index = close === -1 ? statement.length : close + tag[0].length
                code += '\'\''
                continue
            }
        }

        if ((mariadb && (char === '#' || isMariadbDashComment(statement, index)))
            || (! mariadb && char === '-' && next === '-')) {
            const end = statement.indexOf('\n', index)
            index = end === -1 ? statement.length : end
            code += ' '
            continue
        }

        if (mariadb && executable && char === '*' && next === '/') {
            executable = false
            index += 2
            code += ' '
            continue
        }

        if (char === '/' && next === '*') {
            const marker = mariadb ? /^\/\*M?!\d*/.exec(statement.slice(index)) : null

            if (marker !== null && ! executable) {
                executable = true
                index += marker[0].length
                code += ' '
                continue
            }

            let depth = 0
            let end = index

            while (end < statement.length) {
                if (! mariadb && statement[end] === '/' && statement[end + 1] === '*') {
                    depth++
                    end += 2
                    continue
                }

                if (statement[end] === '*' && statement[end + 1] === '/') {
                    depth--
                    end += 2

                    if (mariadb || depth === 0) {
                        break
                    }

                    continue
                }

                end++
            }

            index = Math.min(end, statement.length)
            code += ' '
            continue
        }

        code += char
        index++
    }

    return code.trim()
}

export const codeVariants = (statement: string, dialect: Dialect, identifiers: IdentifierMode): string[] => [
    false,
    true,
].map((backslashEscapes) => codeOf(statement, dialect, {
    backslashEscapes,
    identifiers,
}))

const readKeywords = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH', 'VALUES', 'TABLE'])

const sideEffects: Record<Dialect, RegExp> = {
    mariadb: new RegExp([
        '\\binto\\s+(outfile|dumpfile)\\b',
        '\\bfor\\s+update\\b',
        '\\bnext\\s+value\\s+for\\b',
        '\\b(get_lock|release_lock|release_all_locks|load_file|nextval|setval)\\s*\\(',
    ].join('|'), 'i'),
    postgres: new RegExp([
        '\\binto\\b',
        '\\bfor\\s+update\\b',
        '\\b(nextval|setval)\\s*\\(',
    ].join('|'), 'i'),
    sqlite: /\binto\b/i,
}

export const firstKeyword = (statement: string): string => {
    const match = /^[\s(]*([a-z]+)/i.exec(stripComments(statement))

    return match ? match[1].toUpperCase() : ''
}

const isReadCode = (code: string, dialect: Dialect): boolean => {
    const match = /^[\s(]*([a-z]+)/i.exec(code)
    const keyword = match ? match[1].toUpperCase() : ''

    if (sideEffects[dialect].test(code)) {
        return false
    }

    if (keyword === 'ANALYZE') {
        return dialect === 'mariadb' && /^analyze\s+(format\s*=\s*json\s+)?select\b/i.test(code)
    }

    if (keyword === 'WITH') {
        return ! /\b(insert|update|delete|replace|merge)\b/i.test(code)
    }

    return readKeywords.has(keyword)
}

export const isReadStatement = (statement: string, dialect: Dialect = 'mariadb'): boolean =>
    codeVariants(statement, dialect, 'mask').every((code) => isReadCode(code, dialect))
