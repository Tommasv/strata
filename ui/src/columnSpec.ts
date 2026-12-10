import type { Column } from './api'

export type DefaultKind = 'none' | 'null' | 'value' | 'expression'

export type ColumnSpec = {
    name: string
    type: string
    nullable: boolean
    defaultKind: DefaultKind
    defaultValue: string
    autoIncrement: boolean
    comment: string
    after: string | null
    generated: {
        expression: string
        stored: boolean
    } | null
}

export const defaultKindOf = (value: string | null): DefaultKind => {
    if (value === null) {
        return 'none'
    }

    if (value === 'NULL') {
        return 'null'
    }

    return /^'.*'(::[\w ]+)?$/s.test(value) || /^-?\d+(\.\d+)?$/.test(value) ? 'value' : 'expression'
}

export const unquote = (value: string | null): string => {
    if (value === null) {
        return ''
    }

    const quoted = /^'(.*)'(::[\w ]+)?$/s.exec(value)

    return quoted === null ? value : quoted[1].replaceAll('\'\'', '\'')
}

export const isAutoIncrement = (column: Column): boolean => column.extra.includes('auto_increment')
    || column.extra.startsWith('identity')

export const movable = (column: Column): boolean => ! column.generated && ! /on update/i.test(column.extra)

export const generationOf = (column: Column): ColumnSpec['generated'] => column.expression === undefined
    ? null
    : {
        expression: column.expression,
        stored: /stored/i.test(column.extra),
    }

export const columnSpecOf = (column: Column, after: string | null): ColumnSpec => {
    const kind = defaultKindOf(column.defaultValue)

    return {
        name: column.name,
        type: column.columnType,
        nullable: column.nullable,
        defaultKind: kind,
        defaultValue: kind === 'null' ? '' : unquote(column.defaultValue),
        autoIncrement: isAutoIncrement(column),
        comment: column.comment,
        after,
        generated: generationOf(column),
    }
}
