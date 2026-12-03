import type { EngineKind } from '../config.js'
import { quoteIdentifier } from '../sql.js'

const doubleQuote = (name: string): string => `"${name.replaceAll('"', '""')}"`

const names: Record<EngineKind, string> = {
    mariadb: 'MariaDB',
    postgres: 'PostgreSQL',
    sqlite: 'SQLite',
}

export const engineName = (engine: EngineKind): string => names[engine]

export const quoteName = (engine: EngineKind, name: string): string =>
    engine === 'mariadb' ? quoteIdentifier(name) : doubleQuote(name)

export const quoteTable = (engine: EngineKind, table: string): string => {
    if (engine === 'mariadb') {
        return quoteIdentifier(table)
    }

    if (engine === 'sqlite') {
        return doubleQuote(table)
    }

    const dot = table.indexOf('.')

    return dot > 0
        ? `${doubleQuote(table.slice(0, dot))}.${doubleQuote(table.slice(dot + 1))}`
        : `${doubleQuote('public')}.${doubleQuote(table)}`
}

export const quoteString = (engine: EngineKind, value: string): string => engine === 'mariadb'
    ? `'${value.replaceAll('\\', '\\\\').replaceAll('\'', '\'\'')}'`
    : `'${value.replaceAll('\'', '\'\'')}'`

export const maxIndexName = (engine: EngineKind): number => engine === 'postgres' ? 63 : 64

export const createIndexSql = (engine: EngineKind, table: string, name: string, parts: string[]): string =>
    engine === 'mariadb'
        ? `ALTER TABLE ${quoteIdentifier(table)} ADD INDEX ${quoteIdentifier(name)} (${parts.join(', ')});`
        : `CREATE INDEX ${doubleQuote(name)} ON ${quoteTable(engine, table)} (${parts.join(', ')});`

export const dropIndexSql = (engine: EngineKind, table: string, name: string): string => {
    if (engine === 'mariadb') {
        return `ALTER TABLE ${quoteIdentifier(table)} DROP INDEX ${quoteIdentifier(name)};`
    }

    if (engine === 'sqlite') {
        return `DROP INDEX ${doubleQuote(name)};`
    }

    const dot = table.indexOf('.')
    const schema = dot > 0 ? table.slice(0, dot) : 'public'

    return `DROP INDEX ${doubleQuote(schema)}.${doubleQuote(name)};`
}

export const dayAfter = (engine: EngineKind, value: string): string => {
    if (engine === 'postgres') {
        return `${quoteString(engine, value)}::date + 1`
    }

    return engine === 'sqlite'
        ? `date(${quoteString(engine, value)}, '+1 day')`
        : `${quoteString(engine, value)} + INTERVAL 1 DAY`
}
