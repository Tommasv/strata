import { dateKindOf, type DateKind } from './dateInput.js'

export type FieldKind = 'enum' | 'set' | 'boolean' | 'binary' | 'date' | 'longText' | 'text'

export type FieldColumn = {
    name: string
    dataType: string
    columnType: string
    options?: string[]
}

export type FileDraft = {
    name: string
    size: number
    base64: string
}

export type Suggestion = {
    value: string
    label: string
}

const longTextTypes = new Set(['text', 'mediumtext', 'longtext', 'json', 'jsonb', 'clob'])
const binaryTypes = new Set(['blob', 'tinyblob', 'mediumblob', 'longblob', 'binary', 'varbinary', 'bytea'])

export const databaseFunctions: Record<DateKind, {
    value: string
    label: string
}> = {
    date: {
        value: 'currentDate',
        label: 'CURRENT_DATE',
    },
    datetime: {
        value: 'now',
        label: 'NOW()',
    },
    time: {
        value: 'currentTime',
        label: 'CURRENT_TIME',
    },
}

export const isDatabaseFunction = (name: string): boolean =>
    Object.values(databaseFunctions).some((item) => item.value === name)

export const maxUploadBytes = 5 * 1024 * 1024
const labelNames = ['name', 'title', 'label', 'username', 'email', 'code', 'slug']

export const fieldKindOf = (column: FieldColumn): FieldKind => {
    if (column.options !== undefined) {
        return /^set\(/i.test(column.columnType) ? 'set' : 'enum'
    }

    if (column.dataType === 'boolean' || /^tinyint\(1\)/i.test(column.columnType)) {
        return 'boolean'
    }

    if (binaryTypes.has(column.dataType) && column.columnType !== 'ANY') {
        return 'binary'
    }

    if (dateKindOf(column.dataType) !== null) {
        return 'date'
    }

    return longTextTypes.has(column.dataType) ? 'longText' : 'text'
}

export const booleanValues = (postgres: boolean): [string, string] => postgres ? ['true', 'false'] : ['1', '0']

export const acceptsHash = (column: FieldColumn): boolean =>
    ['text', 'longText'].includes(fieldKindOf(column)) && /char|text|clob/i.test(column.columnType || column.dataType)

export const acceptsUuid = (column: FieldColumn): boolean =>
    column.dataType === 'uuid' || /^(var)?char\((3[6-9]|[4-9]\d|\d{3,})\)/i.test(column.columnType)

export const splitSet = (value: string | null): string[] =>
    value === null || value === '' ? [] : value.split(',')

export const joinSet = (options: string[], chosen: string[]): string =>
    options.filter((option) => chosen.includes(option)).join(',')

export const labelColumnOf = (columns: FieldColumn[], keyColumn: string): string | null => {
    const textual = columns.filter((column) => column.name !== keyColumn
        && /char|text/i.test(column.columnType || column.dataType))

    return labelNames.map((name) => textual.find((column) => column.name.toLowerCase() === name)?.name)
        .find((name) => name !== undefined) ?? textual[0]?.name ?? null
}
