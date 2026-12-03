type CellValue = string | number | boolean | null | {
    hex: string
}

type Row = Record<string, CellValue>

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'sql'

const plain = (value: CellValue): string => {
    if (value === null) {
        return ''
    }

    if (typeof value === 'object') {
        return `0x${value.hex}`
    }

    return String(value)
}

const csvField = (value: CellValue): string => {
    const text = plain(value)

    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const tsvField = (value: CellValue): string => plain(value).replace(/[\t\r\n]/g, ' ')

export type Dialect = 'mariadb' | 'postgres' | 'sqlite'

const sqlLiteral = (value: CellValue, dialect: Dialect): string => {
    if (value === null) {
        return 'NULL'
    }

    if (typeof value === 'object') {
        return dialect === 'postgres' ? `'\\x${value.hex}'::bytea` : `X'${value.hex}'`
    }

    if (typeof value === 'boolean') {
        return dialect === 'postgres' ? String(value) : value ? '1' : '0'
    }

    if (typeof value === 'number') {
        return String(value)
    }

    const escaped = value.replaceAll('\'', '\'\'')

    return dialect === 'mariadb' ? `'${escaped.replaceAll('\\', '\\\\')}'` : `'${escaped}'`
}

const identifier = (name: string, dialect: Dialect): string => dialect === 'mariadb'
    ? `\`${name.replaceAll('`', '``')}\``
    : `"${name.replaceAll('"', '""')}"`

export const formatRows = (
    rows: Row[],
    columns: string[],
    format: CopyFormat,
    table: string,
    dialect: Dialect,
): string => {
    if (format === 'json') {
        return JSON.stringify(rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))),
            null, 2)
    }

    if (format === 'sql') {
        const target = table.split('.').map((part) => identifier(part, dialect)).join('.')
        const names = columns.map((column) => identifier(column, dialect)).join(', ')

        return rows.map((row) => `INSERT INTO ${target} (${names}) VALUES (`
            + `${columns.map((column) => sqlLiteral(row[column], dialect)).join(', ')});`).join('\n')
    }

    const field = format === 'csv' ? csvField : tsvField
    const separator = format === 'csv' ? ',' : '\t'

    return [
        columns.join(separator),
        ...rows.map((row) => columns.map((column) => field(row[column])).join(separator)),
    ].join('\n')
}
