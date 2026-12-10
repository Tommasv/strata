import { Readable } from 'node:stream'
import { createGunzip, createGzip, createZstdCompress, createZstdDecompress } from 'node:zlib'
import { InvalidRequestError } from '../errors.js'
import { parseCsv, peekCompression } from '../mariadb/transfer.js'
import { statementTable } from '../postgres/script.js'
import {
    wholeDump,
    type Compression,
    type DumpOptions,
    type Filter,
    type ImportProgress,
    type ImportResult,
    type RowFormat,
    type TableStructure,
} from '../types.js'
import { buildWhere } from './browse.js'
import { all, bindable, type Connection, type SqliteClient } from './client.js'
import { literal, quote, splitSqliteStatements } from './sql.js'

const csvCell = (value: unknown): string => {
    if (value === null || value === undefined) {
        return ''
    }

    const text = Buffer.isBuffer(value) ? value.toString('hex') : String(value)

    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const jsonValue = (value: unknown): unknown => {
    if (Buffer.isBuffer(value)) {
        return value.toString('hex')
    }

    return typeof value === 'bigint' ? value.toString() : value
}

export const exportRows = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    rowFormat: RowFormat,
): Readable => {
    const columns = structure.columns.map((column) => column.name)
    const values: unknown[] = []
    const where = buildWhere(filters, new Set(columns), values)
    const table = quote(structure.table.name)
    const sql = `SELECT ${columns.map(quote).join(', ')} FROM ${table}${where === '' ? '' : ` WHERE ${where}`}`

    return Readable.from((function* () {
        const rows = client.read(database).prepare(sql).raw(true).iterate(...values.map(bindable)) as
            Iterable<unknown[]>
        let first = true

        if (rowFormat === 'csv') {
            yield `${columns.map(csvCell).join(',')}\n`
        }

        if (rowFormat === 'json') {
            yield '[\n'
        }

        for (const row of rows) {
            if (rowFormat === 'csv') {
                yield `${row.map(csvCell).join(',')}\n`
            } else if (rowFormat === 'json') {
                yield `${first ? '' : ',\n'}${JSON.stringify(Object.fromEntries(columns
                    .map((column, index) => [column, jsonValue(row[index])])))}`
                first = false
            } else {
                yield `INSERT INTO ${table} (${columns.map(quote).join(', ')}) VALUES (${row.map(literal)
                    .join(', ')});\n`
            }
        }

        if (rowFormat === 'json') {
            yield '\n]\n'
        }
    })())
}

const hasSequence = (connection: Connection): boolean => all(connection,
    'SELECT 1 FROM sqlite_schema WHERE name = \'sqlite_sequence\'').length > 0

const dumpLines = function* (connection: Connection, options: DumpOptions): Generator<string> {
    const chosen = options.tables === null ? null : new Set(options.tables.map((table) => table.name))
    const objects = all<{
        type: string
        name: string
        table: string
        sql: string
    }>(connection, `SELECT type, name, tbl_name AS "table", sql FROM sqlite_schema WHERE sql IS NOT NULL
        AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type = 'table' DESC, rowid`)
        .filter((item) => chosen === null || chosen.has(item.table))
    const structure = options.content !== 'data'

    yield 'PRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n'

    for (const object of objects.filter((item) => item.type === 'table')) {
        if (structure) {
            yield `${object.sql};\n`
        }

        if (/^create\s+virtual\b/i.test(object.sql) || options.content === 'structure') {
            continue
        }

        const columns = all<{
            name: string
            hidden: number
        }>(connection, `PRAGMA table_xinfo(${quote(object.name)})`).filter((column) => column.hidden === 0)
            .map((column) => quote(column.name))

        for (const row of connection.prepare(`SELECT ${columns.join(', ')} FROM ${quote(object.name)}`).raw(true)
            .iterate() as Iterable<unknown[]>) {
            yield `INSERT INTO ${quote(object.name)} (${columns.join(', ')}) VALUES (${row.map(literal).join(', ')});\n`
        }
    }

    const sequences = hasSequence(connection)
        ? all<{
            name: string
            seq: number
        }>(connection, 'SELECT name, seq FROM sqlite_sequence')
            .filter((sequence) => options.content === 'all' && (chosen === null || chosen.has(sequence.name)))
        : []

    for (const sequence of sequences) {
        yield `INSERT INTO sqlite_sequence (name, seq) VALUES (${literal(sequence.name)}, ${sequence.seq});\n`
    }

    for (const object of objects.filter((item) => structure && item.type !== 'table')) {
        yield `${object.sql};\n`
    }

    yield 'COMMIT;\n'
}

export const dumpDatabase = (
    client: SqliteClient,
    database: string,
    compression: Compression,
    options: DumpOptions = wholeDump,
): Readable => {
    const connection = client.read(database)
    const source = Readable.from((function* () {
        for (const line of dumpLines(connection, options)) {
            yield line
        }
    })())

    if (compression === 'none') {
        return source
    }

    return source.pipe(compression === 'gzip' ? createGzip() : createZstdCompress())
}

const readAll = async (input: Readable): Promise<Buffer> => {
    const chunks: Buffer[] = []

    for await (const chunk of input) {
        chunks.push(Buffer.from(chunk as Buffer))
    }

    return Buffer.concat(chunks)
}

const transactionControl = /^(begin|commit|end|rollback)\b(\s+(deferred|immediate|exclusive))?(\s+transaction)?$/i

export const importSql = async (
    client: SqliteClient,
    database: string,
    input: Readable,
    onProgress: (progress: ImportProgress) => void = () => undefined,
): Promise<ImportResult> => {
    const started = performance.now()
    const { compression, rest } = await peekCompression(input)
    const raw = await readAll(rest)
    const text = (compression === 'none'
        ? raw
        : await readAll(Readable.from([raw]).pipe(compression === 'gzip' ? createGunzip() : createZstdDecompress())))
        .toString('utf8')
    const statements = splitSqliteStatements(text)
        .filter((statement) => ! transactionControl.test(statement) && ! /^pragma\s+foreign_keys\b/i.test(statement))
    const blocked = statements.find((statement) => /^(attach|detach|vacuum)\b|\bload_extension\s*\(/i
        .test(statement))

    if (blocked !== undefined) {
        throw new InvalidRequestError(`The file contains a statement that is not allowed: ${blocked.slice(0, 80)}`)
    }

    const connection = client.open(database)
    const seen = new Set<string>()
    let bytes = 0
    connection.pragma('foreign_keys = OFF')

    try {
        connection.transaction(() => {
            for (const statement of statements) {
                bytes += Buffer.byteLength(statement) + 1
                const table = statementTable(statement)

                if (table !== null && ! table.startsWith('sqlite_')) {
                    seen.add(table)
                }

                connection.exec(statement)
                onProgress({
                    bytes,
                    table,
                    tables: seen.size,
                })
            }
        })()
    } catch (error) {
        throw new InvalidRequestError(`Import failed, nothing was changed: ${(error as Error).message}`)
    } finally {
        connection.pragma('foreign_keys = ON')
    }

    return {
        bytes: raw.length,
        tables: seen.size,
        durationMs: Math.round(performance.now() - started),
    }
}

export const importCsv = async (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    input: AsyncIterable<Buffer | string>,
): Promise<number> => {
    const known = new Set(structure.columns.filter((column) => ! column.generated).map((column) => column.name))
    const rows: Array<Array<string | null>> = []
    let header: string[] | null = null

    for await (const row of parseCsv(input)) {
        if (header === null) {
            const unknown = row.filter((name) => ! known.has(name))

            if (unknown.length > 0) {
                throw new InvalidRequestError(`Unknown or generated columns in CSV header: ${unknown.join(', ')}`)
            }

            header = row
            continue
        }

        if (row.length === 1 && row[0] === '') {
            continue
        }

        if (row.length !== header.length) {
            throw new InvalidRequestError(`CSV row ${rows.length + 2} has ${row.length} cells`)
        }

        rows.push(row.map((cell) => cell === '' ? null : cell))
    }

    if (header === null) {
        return 0
    }

    const columns = header
    const connection = client.open(database)
    const statement = connection.prepare(`INSERT INTO ${quote(structure.table.name)} (${columns.map(quote)
        .join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)

    return connection.transaction(() => rows.reduce((inserted, row) => inserted + statement.run(...row).changes, 0))()
}
