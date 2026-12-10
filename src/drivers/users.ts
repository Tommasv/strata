import { InvalidRequestError } from './errors.js'
import type { GrantLevel, UserChange, UserStep } from './types.js'

export const hiddenPassword = '••••••••'

const levels = new Set(['read', 'write', 'full'])

const text = (value: unknown, what: string, pattern: RegExp): string => {
    const result = typeof value === 'string' ? value.trim() : ''

    if (! pattern.test(result)) {
        throw new InvalidRequestError(`Invalid ${what}`)
    }

    return result
}

const password = (value: unknown): string => {
    if (typeof value !== 'string' || value === '' || value.length > 200) {
        throw new InvalidRequestError('Enter a password of up to 200 characters')
    }

    return value
}

const level = (value: unknown, none: boolean): GrantLevel | 'none' => {
    if (typeof value === 'string' && (levels.has(value) || (none && value === 'none'))) {
        return value as GrantLevel | 'none'
    }

    throw new InvalidRequestError('Choose read, read and write, or full access')
}

export const userChange = (body: unknown, hosts: boolean): UserChange => {
    const input = (body ?? {}) as Record<string, unknown>
    const name = text(input.name, 'user name', /^[^\0'"`\\]{1,63}$/)
    const host = hosts ? text(input.host ?? '%', 'host', /^[\w.%:-]{1,255}$/) : null
    const database = (value: unknown): string => text(value, 'database name', /^[^\0]{1,64}$/)

    switch (input.action) {
        case 'create':
            return {
                action: 'create',
                name,
                host,
                password: password(input.password),
                database: input.database === null || input.database === undefined || input.database === ''
                    ? null
                    : database(input.database),
                level: input.database === null || input.database === undefined || input.database === ''
                    ? null
                    : level(input.level, false) as GrantLevel,
            }
        case 'password':
            return {
                action: 'password',
                name,
                host,
                password: password(input.password),
            }
        case 'grant':
            return {
                action: 'grant',
                name,
                host,
                database: database(input.database),
                level: level(input.level, true),
            }
        case 'drop':
            return {
                action: 'drop',
                name,
                host,
            }
        default:
            throw new InvalidRequestError('Unknown user change')
    }
}

export const step = (sql: string, shown = sql, database: string | null = null): UserStep => ({
    sql,
    shown,
    database,
})

const headerOf = (database: string | null): string => database === null
    ? '-- on the server\n'
    : `-- in database ${database}\n`

export const shownSql = (steps: UserStep[]): string => steps.map((item, index) => {
    const previous = index === 0 ? null : steps[index - 1].database
    const header = item.database !== previous ? headerOf(item.database) : ''

    return `${header}${item.shown};`
}).join('\n')
