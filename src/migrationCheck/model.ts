import type { TableStructure } from '../drivers/types.js'
import { isName, splitTopLevel, tokenize, type Token } from './tokens.js'

export type ColumnType = {
    base: string
    args: string[]
    unsigned: boolean
    charset: string | null
}

export type ColumnModel = {
    name: string
    type: ColumnType
    nullable: boolean
    hasDefault: boolean
    generated: 'stored' | 'virtual' | null
    autoIncrement: boolean
}

export type IndexModel = {
    name: string
    columns: string[]
    kind: 'primary' | 'unique' | 'index' | 'fulltext' | 'spatial'
}

export type TableModel = {
    name: string
    columns: ColumnModel[]
    indexes: IndexModel[]
    foreignKeys: string[]
    charset: string | null
    sizeBytes: number | null
    rows: number | null
    createdHere: boolean
}

export type ColumnPosition = {
    first: boolean
    after: string | null
}

const integerBytes: Record<string, number> = {
    tinyint: 1,
    smallint: 2,
    mediumint: 3,
    int: 4,
    integer: 4,
    bigint: 8,
}

const charsetBytes: Record<string, number> = {
    utf8mb4: 4,
    utf8mb3: 3,
    utf8: 3,
    ucs2: 2,
    utf16: 4,
    utf16le: 4,
    utf32: 4,
    latin1: 1,
    latin2: 1,
    ascii: 1,
    binary: 1,
    cp1250: 1,
    cp1251: 1,
}

const textSizes: Record<string, number> = {
    tinytext: 255,
    text: 65535,
    mediumtext: 16777215,
    longtext: 4294967295,
    tinyblob: 255,
    blob: 65535,
    mediumblob: 16777215,
    longblob: 4294967295,
}

const typeAliases: Record<string, string> = {
    integer: 'int',
    dec: 'decimal',
    numeric: 'decimal',
    fixed: 'decimal',
    bool: 'tinyint',
    boolean: 'tinyint',
    int1: 'tinyint',
    int2: 'smallint',
    int3: 'mediumint',
    int4: 'int',
    int8: 'bigint',
    real: 'double',
}

export const bytesPerChar = (charset: string | null): number | null =>
    charset === null ? null : charsetBytes[charset.toLowerCase()] ?? null

export const charsetOfCollation = (collation: string | null): string | null =>
    collation === null || collation === '' ? null : collation.split('_')[0].toLowerCase()

export const columnNameOf = (token: Token | undefined): string => token === undefined
    ? ''
    : token.kind === 'ident' ? token.value : token.text

export const parseType = (tokens: Token[], start: number): {
    type: ColumnType
    end: number
} => {
    let index = start
    let base = (tokens[index]?.value ?? '').toLowerCase()
    index++

    if (base === 'double' && tokens[index]?.value === 'precision') {
        index++
    }

    if ((base === 'character' || base === 'char') && tokens[index]?.value === 'varying') {
        base = 'varchar'
        index++
    }

    const args: string[] = []

    if (tokens[index]?.value === '(') {
        let depth = 0
        let current = ''

        for (; index < tokens.length; index++) {
            const token = tokens[index]

            if (token.value === '(') {
                depth++

                if (depth === 1) {
                    continue
                }
            }

            if (token.value === ')') {
                depth--

                if (depth === 0) {
                    index++
                    break
                }
            }

            if (depth === 1 && token.value === ',') {
                args.push(current)
                current = ''
                continue
            }

            current += token.kind === 'string' ? token.value : token.text
        }

        args.push(current)
    }

    let unsigned = false
    let charset: string | null = null

    for (; index < tokens.length; index++) {
        const word = tokens[index].value

        if (word === 'unsigned') {
            unsigned = true
        } else if (word === 'signed' || word === 'zerofill') {
            continue
        } else if (word === 'character' && tokens[index + 1]?.value === 'set') {
            charset = tokens[index + 2]?.value.toLowerCase() ?? null
            index += 2
        } else if (word === 'charset') {
            charset = tokens[index + 1]?.value.toLowerCase() ?? null
            index++
        } else if (word === 'binary' && ['char', 'varchar', 'text'].includes(base)) {
            continue
        } else {
            break
        }
    }

    const normalized = typeAliases[base] ?? base

    return {
        type: {
            base: normalized,
            args: normalized in integerBytes ? [] : args.map((arg) => arg.trim()),
            unsigned,
            charset,
        },
        end: index,
    }
}

const skipParens = (tokens: Token[], start: number): number => {
    let depth = 0

    for (let index = start; index < tokens.length; index++) {
        if (tokens[index].value === '(') {
            depth++
        }

        if (tokens[index].value === ')') {
            depth--

            if (depth === 0) {
                return index + 1
            }
        }
    }

    return tokens.length
}

export const parseColumnDefinition = (name: string, tokens: Token[], start: number): {
    column: ColumnModel
    position: ColumnPosition
    explicitNull: boolean
    charset: string | null
    inlineKey: IndexModel['kind'] | null
} => {
    const { type, end } = parseType(tokens, start)
    const column: ColumnModel = {
        name,
        type,
        nullable: true,
        hasDefault: false,
        generated: null,
        autoIncrement: false,
    }
    const position: ColumnPosition = {
        first: false,
        after: null,
    }
    let explicitNull = false
    let inlineKey: IndexModel['kind'] | null = null

    for (let index = end; index < tokens.length; index++) {
        const word = tokens[index].kind === 'word' ? tokens[index].value : ''

        if (word === 'not' && tokens[index + 1]?.value === 'null') {
            column.nullable = false
            explicitNull = true
            index++
        } else if (word === 'null') {
            column.nullable = true
            explicitNull = true
        } else if (word === 'default') {
            column.hasDefault = true
            index = tokens[index + 1]?.value === '(' ? skipParens(tokens, index + 1) - 1 : index + 1
        } else if (word === 'auto_increment') {
            column.autoIncrement = true
        } else if (word === 'as' || (word === 'generated' && tokens[index + 1]?.value === 'always')) {
            index = skipParens(tokens, tokens.findIndex((token, at) => at > index && token.value === '(')) - 1
            column.generated = 'virtual'
        } else if (word === 'stored' || word === 'persistent') {
            column.generated = 'stored'
        } else if (word === 'virtual') {
            column.generated = 'virtual'
        } else if (word === 'primary') {
            inlineKey = 'primary'
            column.nullable = false
        } else if (word === 'unique') {
            inlineKey = 'unique'
        } else if (word === 'first') {
            position.first = true
        } else if (word === 'after') {
            position.after = columnNameOf(tokens[index + 1])
            index++
        } else if (word === 'check' || word === 'references') {
            const open = tokens.findIndex((token, at) => at > index && token.value === '(')
            index = open === -1 ? tokens.length : skipParens(tokens, open) - 1
        } else if (word === 'comment' || word === 'collate' || word === 'on') {
            index += word === 'on' ? 2 : 1
        }
    }

    if (column.autoIncrement && ! explicitNull) {
        column.nullable = false
    }

    return {
        column,
        position,
        explicitNull,
        charset: type.charset,
        inlineKey,
    }
}

export const indexColumns = (tokens: Token[], start: number): string[] => {
    const open = tokens.findIndex((token, at) => at >= start && token.value === '(')

    if (open === -1) {
        return []
    }

    const inner = tokens.slice(open + 1, skipParens(tokens, open) - 1)

    return splitTopLevel(inner).map((part) => isName(part[0]) ? columnNameOf(part[0]) : '').filter((name) =>
        name !== '')
}

export const parseIndexDefinition = (tokens: Token[]): IndexModel | null => {
    let index = 0

    if (tokens[index]?.value === 'constraint') {
        index += tokens[index + 1]?.kind === 'word' && ['primary', 'unique', 'foreign', 'check']
            .includes(tokens[index + 1].value) ? 1 : 2
    }

    const word = tokens[index]?.value
    const kinds: Record<string, IndexModel['kind']> = {
        primary: 'primary',
        unique: 'unique',
        fulltext: 'fulltext',
        spatial: 'spatial',
        index: 'index',
        key: 'index',
    }
    const kind = word === undefined ? undefined : kinds[word]

    if (kind === undefined) {
        return null
    }

    index++

    while (['key', 'index', 'if', 'not', 'exists'].includes(tokens[index]?.value ?? '')) {
        index++
    }

    const named = tokens[index] !== undefined && tokens[index].value !== '(' && tokens[index].value !== 'using'
    const name = kind === 'primary' ? 'PRIMARY' : named ? columnNameOf(tokens[index]) : ''
    const columns = indexColumns(tokens, index)

    return {
        name: name === '' ? columns[0] ?? '' : name,
        columns,
        kind,
    }
}

const parseCreateTable = (name: string, tokens: Token[]): TableModel => {
    const open = tokens.findIndex((token) => token.value === '(')
    const close = open === -1 ? tokens.length : skipParens(tokens, open)
    const table: TableModel = {
        name,
        columns: [],
        indexes: [],
        foreignKeys: [],
        charset: null,
        sizeBytes: 0,
        rows: 0,
        createdHere: true,
    }

    for (const part of open === -1 ? [] : splitTopLevel(tokens.slice(open + 1, close - 1))) {
        const index = parseIndexDefinition(part)

        if (index !== null) {
            table.indexes.push(index)
            continue
        }

        if (part.some((token) => token.value === 'foreign')) {
            const at = part.findIndex((token) => token.value === 'constraint')
            table.foreignKeys.push(at === -1 ? '' : columnNameOf(part[at + 1]))
            continue
        }

        if (part[0]?.value === 'constraint' || part[0]?.value === 'check' || ! isName(part[0])) {
            continue
        }

        const definition = parseColumnDefinition(columnNameOf(part[0]), part, 1)
        table.columns.push(definition.column)

        if (definition.inlineKey !== null) {
            table.indexes.push({
                name: definition.inlineKey === 'primary' ? 'PRIMARY' : definition.column.name,
                columns: [definition.column.name],
                kind: definition.inlineKey,
            })
        }
    }

    const options = tokens.slice(close)
    const charsetAt = options.findIndex((token, at) => token.value === 'charset'
        || (token.value === 'set' && options[at - 1]?.value === 'character'))

    if (charsetAt !== -1) {
        const value = options[charsetAt + 1]?.value === '=' ? options[charsetAt + 2] : options[charsetAt + 1]
        table.charset = value?.value.toLowerCase() ?? null
    }

    return table
}

export const createdTable = (name: string, sql: string): TableModel => parseCreateTable(name, tokenize(sql))

export const tableFromStructure = (structure: TableStructure): TableModel => ({
    name: structure.table.name,
    columns: structure.columns.map((column) => ({
        name: column.name,
        type: {
            ...parseType(tokenize(column.columnType), 0).type,
            charset: charsetOfCollation(column.collation),
        },
        nullable: column.nullable,
        hasDefault: column.defaultValue !== null || column.nullable,
        generated: column.generated ? /stored|persistent/i.test(column.extra) ? 'stored' : 'virtual' : null,
        autoIncrement: /auto_increment/i.test(column.extra),
    })),
    indexes: structure.indexes.map((index) => ({
        name: index.name,
        columns: index.columns,
        kind: index.primary ? 'primary' : index.unique ? 'unique' : /fulltext/i.test(index.type)
            ? 'fulltext'
            : /spatial/i.test(index.type) ? 'spatial' : 'index',
    })),
    foreignKeys: structure.foreignKeys.filter((key) => ! key.inferred).map((key) => key.name),
    charset: charsetOfCollation(structure.table.collation),
    sizeBytes: structure.table.sizeBytes,
    rows: structure.table.estimatedRows,
    createdHere: false,
})

export type TypeChange = {
    kind: 'none' | 'varchar-extend-same-bytes' | 'varchar-extend-cross-bytes' | 'type-change' | 'enum-append'
        | 'enum-change' | 'column-charset'
    lossy: string | null
}

const typeText = (type: ColumnType): string =>
    `${type.base}${type.args.length === 0 ? '' : `(${type.args.join(',')})`}${type.unsigned ? ' unsigned' : ''}`

const integerRange = (base: string, unsigned: boolean): [number, number] => {
    const bits = integerBytes[base] * 8

    return unsigned ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1]
}

const stringLength = (type: ColumnType): number | null => {
    if (type.base in textSizes) {
        return textSizes[type.base]
    }

    return ['char', 'varchar', 'binary', 'varbinary'].includes(type.base) ? Number(type.args[0] ?? 1) : null
}

const lengthBytes = (length: number, charsetBytesPerChar: number): number => length * charsetBytesPerChar > 255 ? 2 : 1

export const classifyTypeChange = (
    before: ColumnType,
    after: ColumnType,
    tableCharset: string | null,
): TypeChange => {
    const fromCharset = before.charset ?? tableCharset
    const toCharset = after.charset ?? fromCharset
    const sameType = typeText(before) === typeText(after)

    if (sameType && (after.charset === null || fromCharset === toCharset)) {
        return {
            kind: 'none',
            lossy: null,
        }
    }

    if (sameType) {
        const fromBytes = bytesPerChar(fromCharset)
        const toBytes = bytesPerChar(toCharset)

        return {
            kind: 'column-charset',
            lossy: fromBytes !== null && toBytes !== null && toBytes < fromBytes
                ? `characters that ${toCharset} cannot store are replaced by ? or make the ALTER fail`
                : null,
        }
    }

    if (before.base in integerBytes && after.base in integerBytes) {
        const [fromMin, fromMax] = integerRange(before.base, before.unsigned)
        const [toMin, toMax] = integerRange(after.base, after.unsigned)

        return {
            kind: 'type-change',
            lossy: toMin > fromMin || toMax < fromMax
                ? `${typeText(after)} holds ${toMin} to ${toMax}, ${typeText(before)} holds ${fromMin} to ${fromMax}; `
                    + 'values outside the range make the ALTER fail or are clipped'
                : null,
        }
    }

    if (before.base === 'enum' && after.base === 'enum' || before.base === 'set' && after.base === 'set') {
        const removed = before.args.filter((value) => ! after.args.includes(value))
        const appended = after.args.length >= before.args.length
            && before.args.every((value, index) => after.args[index] === value)
        const storageGrows = before.base === 'enum'
            ? before.args.length <= 255 && after.args.length > 255
            : Math.ceil(before.args.length / 8) !== Math.ceil(after.args.length / 8)

        return {
            kind: appended && ! storageGrows ? 'enum-append' : 'enum-change',
            lossy: removed.length === 0
                ? null
                : `rows with ${removed.map((value) => `'${value}'`).join(', ')} lose the value (it becomes '' or `
                    + 'the ALTER fails)',
        }
    }

    const fromLength = stringLength(before)
    const toLength = stringLength(after)

    if (fromLength !== null && toLength !== null) {
        const fromBytes = bytesPerChar(fromCharset)
        const toBytes = bytesPerChar(toCharset)
        const lossy = toLength < fromLength
            ? `values longer than ${toLength} characters are cut or make the ALTER fail`
            : fromBytes !== null && toBytes !== null && toBytes < fromBytes
                ? `characters that ${toCharset} cannot store are replaced by ? or make the ALTER fail`
                : null

        if (before.base === 'varchar' && after.base === 'varchar' && toLength >= fromLength
            && fromCharset === toCharset) {
            const perChar = fromBytes ?? 4

            return {
                kind: fromBytes !== null && lengthBytes(fromLength, perChar) === lengthBytes(toLength, perChar)
                    ? 'varchar-extend-same-bytes'
                    : 'varchar-extend-cross-bytes',
                lossy,
            }
        }

        return {
            kind: 'type-change',
            lossy,
        }
    }

    if (before.base === 'decimal' && after.base === 'decimal') {
        const [fromPrecision, fromScale] = [Number(before.args[0] ?? 10), Number(before.args[1] ?? 0)]
        const [toPrecision, toScale] = [Number(after.args[0] ?? 10), Number(after.args[1] ?? 0)]

        return {
            kind: 'type-change',
            lossy: toPrecision - toScale < fromPrecision - fromScale
                ? `${typeText(after)} stores fewer digits before the decimal point; larger values make the ALTER fail`
                : toScale < fromScale
                    ? `${typeText(after)} rounds values to ${toScale} decimal places`
                    : before.unsigned !== after.unsigned && after.unsigned
                        ? 'negative values make the ALTER fail'
                        : null,
        }
    }

    return {
        kind: 'type-change',
        lossy: `${typeText(before)} → ${typeText(after)}: check that every value converts without loss`,
    }
}
