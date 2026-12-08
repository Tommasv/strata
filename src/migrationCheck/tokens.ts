import { splitStatements } from '../sql.js'

export type Token = {
    kind: 'word' | 'ident' | 'string' | 'number' | 'punct'
    text: string
    value: string
}

export type SourceStatement = {
    file: string | null
    line: number
    sql: string
}

const isWordChar = (char: string): boolean => /[\w$]/.test(char)

export const tokenize = (source: string): Token[] => {
    const tokens: Token[] = []
    let index = 0

    while (index < source.length) {
        const char = source[index]

        if (/\s/.test(char)) {
            index++
            continue
        }

        if ((char === '-' && /^--(\s|$)/.test(source.slice(index, index + 3))) || char === '#') {
            const end = source.indexOf('\n', index)
            index = end === -1 ? source.length : end
            continue
        }

        if (char === '/' && source.startsWith('/*', index) && ! source.startsWith('/*!', index)) {
            const end = source.indexOf('*/', index + 2)
            index = end === -1 ? source.length : end + 2
            continue
        }

        if (char === '/' && source.startsWith('/*!', index)) {
            const end = source.indexOf('*/', index)
            const body = source.slice(index + 3, end === -1 ? source.length : end).replace(/^\d{5,6}/, '')
            tokens.push(...tokenize(body))
            index = end === -1 ? source.length : end + 2
            continue
        }

        if (char === '\'' || char === '"' || char === '`') {
            let end = index + 1
            let value = ''

            while (end < source.length) {
                if (source[end] === '\\' && char !== '`') {
                    value += source[end + 1] ?? ''
                    end += 2
                    continue
                }

                if (source[end] === char) {
                    if (source[end + 1] === char) {
                        value += char
                        end += 2
                        continue
                    }

                    break
                }

                value += source[end]
                end++
            }

            tokens.push({
                kind: char === '`' ? 'ident' : 'string',
                text: source.slice(index, end + 1),
                value,
            })
            index = end + 1
            continue
        }

        if (/\d/.test(char)) {
            let end = index

            while (end < source.length && /[\d.]/.test(source[end])) {
                end++
            }

            if (end < source.length && isWordChar(source[end])) {
                while (end < source.length && isWordChar(source[end])) {
                    end++
                }

                tokens.push({
                    kind: 'word',
                    text: source.slice(index, end),
                    value: source.slice(index, end).toLowerCase(),
                })
            } else {
                tokens.push({
                    kind: 'number',
                    text: source.slice(index, end),
                    value: source.slice(index, end),
                })
            }

            index = end
            continue
        }

        if (isWordChar(char)) {
            let end = index

            while (end < source.length && isWordChar(source[end])) {
                end++
            }

            tokens.push({
                kind: 'word',
                text: source.slice(index, end),
                value: source.slice(index, end).toLowerCase(),
            })
            index = end
            continue
        }

        tokens.push({
            kind: 'punct',
            text: char,
            value: char,
        })
        index++
    }

    return tokens
}

export const splitTopLevel = (tokens: Token[]): Token[][] => {
    const parts: Token[][] = [[]]
    let depth = 0

    for (const token of tokens) {
        if (token.kind === 'punct' && token.value === '(') {
            depth++
        }

        if (token.kind === 'punct' && token.value === ')') {
            depth--
        }

        if (depth === 0 && token.kind === 'punct' && token.value === ',') {
            parts.push([])
            continue
        }

        parts[parts.length - 1].push(token)
    }

    return parts.filter((part) => part.length > 0)
}

export const isName = (token: Token | undefined): boolean => token !== undefined
    && (token.kind === 'ident' || token.kind === 'word')

export const join = (tokens: Token[]): string => {
    let text = ''

    for (const [index, token] of tokens.entries()) {
        const previous = tokens[index - 1]
        const tight = previous === undefined || token.text === ')' || token.text === ',' || token.text === '.'
            || previous.text === '(' || previous.text === '.' || (token.text === '(' && previous.kind !== 'punct'
                && ! ['as', 'check', 'key', 'index', 'unique', 'references', 'in'].includes(previous.value))

        text += tight ? token.text : ` ${token.text}`
    }

    return text
}

export const statementsOf = (source: string, file: string | null): SourceStatement[] => {
    let offset = 0

    return splitStatements(source).map((sql) => {
        const at = source.indexOf(sql, offset)
        const lead = /^(\s|--[^\n]*|#[^\n]*|\/\*(?!!)[\s\S]*?\*\/)*/.exec(sql)?.[0].length ?? 0
        const start = (at === -1 ? offset : at) + lead
        offset = at === -1 ? offset : at + sql.length

        return {
            file,
            line: source.slice(0, start).split('\n').length,
            sql,
        }
    })
}
