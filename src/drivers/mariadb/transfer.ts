import { spawn } from 'node:child_process'
import { PassThrough, Readable, Transform, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, createZstdCompress, createZstdDecompress } from 'node:zlib'
import { format, type SqlValue } from 'mysql2'
import { qualified, quoteIdentifier } from '../../sql.js'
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
import { buildWhere, InvalidRequestError } from './browse.js'
import { coreOf, normalizeValue, withConnection, type Client } from './client.js'

export type { Compression, ImportProgress, ImportResult, RowFormat }

const exportValue = (value: unknown): string | number | boolean | null => {
    if (Buffer.isBuffer(value)) {
        return `0x${value.toString('hex')}`
    }

    const normalized = normalizeValue(value)

    return typeof normalized === 'object' && normalized !== null ? normalized.hex : normalized
}

const csvCell = (value: unknown): string => {
    const normalized = exportValue(value)

    if (normalized === null) {
        return ''
    }

    const text = String(normalized)

    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export const exportRows = (
    client: Client,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    rowFormat: RowFormat,
): Readable => {
    const columns = structure.columns.map((column) => column.name)
    const where = buildWhere(filters, new Set(columns))
    const sql = `SELECT * FROM ${qualified(database, structure.table.name)}`
        + (where.sql === '' ? '' : ` WHERE ${where.sql}`)
    const output = new PassThrough()
    const table = quoteIdentifier(structure.table.name)
    let first = true

    void withConnection(client, async (connection) => {
        if (rowFormat === 'csv') {
            output.write(`${columns.map(csvCell).join(',')}\n`)
        }

        if (rowFormat === 'json') {
            output.write('[\n')
        }

        const rows = coreOf(connection).query(sql, where.values).stream()
        const encode = new Transform({
            objectMode: true,
            transform(row: Record<string, unknown>, _encoding, done) {
                const values = columns.map((column) => row[column])

                if (rowFormat === 'csv') {
                    done(null, `${values.map(csvCell).join(',')}\n`)

                    return
                }

                if (rowFormat === 'json') {
                    const object = Object.fromEntries(
                        columns.map((column, index) => [column, exportValue(values[index])]),
                    )
                    done(null, `${first ? '' : ',\n'}${JSON.stringify(object)}`)
                    first = false

                    return
                }

                done(null, `${format(`INSERT INTO ${table} (${columns.map(quoteIdentifier).join(', ')}) VALUES (?);`, [
                    values as SqlValue[],
                ])}\n`)
            },
        })

        await pipeline(rows, encode, output as Writable, {
            end: false,
        })

        if (rowFormat === 'json') {
            output.write('\n]\n')
        }

        output.end()
    }).catch((error: Error) => output.destroy(error))

    return output
}

const clientEnvironment = (client: Client): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    MYSQL_PWD: client.config.password,
})

const connectionArguments = (client: Client): string[] => [
    `--host=${client.config.host}`,
    `--port=${client.config.port}`,
    `--user=${client.config.user}`,
]

export const dumpArguments = (database: string, options: DumpOptions): string[] => [
    '--single-transaction',
    '--quick',
    '--hex-blob',
    '--skip-lock-tables',
    ...options.content === 'data' ? ['--no-create-info', '--skip-triggers'] : ['--triggers'],
    ...options.content === 'structure' ? ['--no-data'] : [],
    ...options.content !== 'data' && options.tables === null ? ['--routines', '--events'] : [],
    ...options.tables === null
        ? ['--databases', database]
        : [database, ...options.tables.map((table) => table.name)],
]

export const dumpDatabase = (
    client: Client,
    database: string,
    compression: Compression,
    options: DumpOptions = wholeDump,
): Readable => {
    const dump = spawn('mariadb-dump', [
        ...connectionArguments(client),
        ...dumpArguments(database, options),
    ], {
        env: clientEnvironment(client),
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output = new PassThrough()
    let stderr = ''
    dump.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
    })
    const compressor = compression === 'gzip' ? createGzip() : compression === 'zstd' ? createZstdCompress() : null
    const source = compressor === null ? dump.stdout : dump.stdout.pipe(compressor)
    source.pipe(output, {
        end: false,
    })
    let exitCode: number | null = null
    let sourceEnded = false
    const finish = () => {
        if (exitCode === null || ! sourceEnded) {
            return
        }

        if (exitCode === 0) {
            output.end()
        } else {
            output.destroy(new Error(`mariadb-dump failed: ${stderr.trim()}`))
        }
    }

    source.on('end', () => {
        sourceEnded = true
        finish()
    })
    dump.on('close', (code) => {
        exitCode = code ?? 1
        finish()
    })

    return output
}

const magic = (chunk: Buffer): Compression => {
    if (chunk[0] === 0x1f && chunk[1] === 0x8b) {
        return 'gzip'
    }

    if (chunk.readUInt32LE(0) === 0xfd2fb528) {
        return 'zstd'
    }

    return 'none'
}

export const peekCompression = async (input: Readable): Promise<{
    compression: Compression
    rest: Readable
}> => {
    const iterator = input[Symbol.asyncIterator]()
    const firstChunk = await iterator.next()

    if (firstChunk.done === true) {
        throw new InvalidRequestError('The uploaded file is empty')
    }

    const head = Buffer.from(firstChunk.value as Buffer)

    return {
        compression: head.length >= 4 ? magic(head) : 'none',
        rest: Readable.from((async function* () {
            yield head

            for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
                yield next.value as Buffer
            }
        })()),
    }
}

const mysqlOnlyComment = /\/\*!80\d{3}\s[^*]*\*\//g

const replicationStatement = /^SET @@(?:GLOBAL\.GTID_PURGED|SESSION\.SQL_LOG_BIN)\s*=[^;]*;/gm

const definer = /\/\*!50017 DEFINER=`[^`]*`@`[^`]*`\s*\*\/|DEFINER=`[^`]*`@`[^`]*`\s*/g

const mysqlCollation = /utf8mb4_(?:[a-z]{2,3}_)?0900_[a-z_]+/g

const databaseStatement = /^(?:CREATE DATABASE\b[^;]*|USE\s+[^;]*);[ \t\r]*$/gim

export const mysqlCompatibility = (rewriteCollations: boolean, isolated = false): Transform => {
    let pending = ''
    const fix = (text: string): string => {
        const plain = (isolated ? text.replace(databaseStatement, '') : text).replace(replicationStatement, '')
            .replace(mysqlOnlyComment, '').replace(definer, '')

        return rewriteCollations
            ? plain.replace(mysqlCollation, (name) => name.endsWith('_bin') ? 'utf8mb4_bin' : 'utf8mb4_unicode_520_ci')
            : plain
    }

    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            const text = pending + chunk.toString('latin1')
            const cut = text.lastIndexOf('\n') + 1

            if (cut === 0 && text.length < 1048576) {
                pending = text
                done()

                return
            }

            const ready = cut === 0 ? text : text.slice(0, cut)
            pending = cut === 0 ? '' : text.slice(cut)
            done(null, Buffer.from(fix(ready), 'latin1'))
        },
        flush(done) {
            done(null, Buffer.from(fix(pending), 'latin1'))
        },
    })
}

const knowsMysqlCollations = async (client: Client): Promise<boolean> => withConnection(client, async (connection) => {
    const [rows] = await connection.query(
        'SELECT 1 FROM information_schema.COLLATIONS WHERE COLLATION_NAME = \'utf8mb4_0900_ai_ci\'',
    )

    return (rows as unknown[]).length > 0
})

export const importSql = async (
    client: Client,
    database: string,
    input: Readable,
    onProgress: (progress: ImportProgress) => void = () => undefined,
    isolated = false,
): Promise<ImportResult> => {
    const started = performance.now()
    const compatibility = mysqlCompatibility(! await knowsMysqlCollations(client), isolated)
    const { compression, rest } = await peekCompression(input)
    let bytes = 0
    let table: string | null = null
    const seen = new Set<string>()
    let tail = ''
    const counter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length
            done(null, chunk)
        },
    })
    const tracker = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            const text = tail + chunk.toString('latin1')

            for (const match of text.matchAll(/(?:CREATE TABLE|INSERT INTO)\s+(?:IF NOT EXISTS\s+)?`?([\w$]+)`?/gi)) {
                table = match[1]
                seen.add(match[1])
            }

            tail = text.slice(-200)
            onProgress({
                bytes,
                table,
                tables: seen.size,
            })
            done(null, chunk)
        },
    })
    const child = spawn('mariadb', [...connectionArguments(client), '--batch', '--binary-mode', database], {
        env: clientEnvironment(client),
        stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
    })
    const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1)))
    const feed = compression === 'gzip'
        ? pipeline(rest, counter, createGunzip(), tracker, compatibility, child.stdin)
        : compression === 'zstd'
            ? pipeline(rest, counter, createZstdDecompress(), tracker, compatibility, child.stdin)
            : pipeline(rest, counter, tracker, compatibility, child.stdin)
    await feed.catch(() => undefined)
    const code = await exited

    if (code !== 0) {
        throw new InvalidRequestError(`Import failed: ${stderr.trim()}`)
    }

    return {
        bytes,
        tables: seen.size,
        durationMs: Math.round(performance.now() - started),
    }
}

export const parseCsv = async function* (
    input: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
): AsyncGenerator<string[]> {
    let row: string[] = []
    let cell = ''
    let quoted = false
    let pendingQuote = false

    for await (const chunk of input) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')

        for (const char of text) {
            if (quoted) {
                if (pendingQuote) {
                    pendingQuote = false

                    if (char === '"') {
                        cell += '"'
                        continue
                    }

                    quoted = false
                } else if (char === '"') {
                    pendingQuote = true
                    continue
                } else {
                    cell += char
                    continue
                }
            }

            if (char === '"' && cell === '') {
                quoted = true
            } else if (char === ',') {
                row.push(cell)
                cell = ''
            } else if (char === '\n') {
                row.push(cell.endsWith('\r') ? cell.slice(0, -1) : cell)
                yield row
                row = []
                cell = ''
            } else {
                cell += char
            }
        }
    }

    if (cell !== '' || row.length > 0) {
        row.push(cell)
        yield row
    }
}

export const importCsv = async (
    client: Client,
    database: string,
    structure: TableStructure,
    input: AsyncIterable<Buffer | string>,
): Promise<number> => {
    const known = new Set(structure.columns.filter((column) => ! column.generated).map((column) => column.name))
    let header: string[] | null = null
    let batch: Array<Array<string | null>> = []
    let inserted = 0

    return withConnection(client, async (connection) => {
        await connection.beginTransaction()

        try {
            const flush = async () => {
                if (batch.length === 0 || header === null) {
                    return
                }

                await connection.query(
                    `INSERT INTO ${qualified(database, structure.table.name)} (${header.map(quoteIdentifier)
                        .join(', ')}) VALUES ?`,
                    [batch],
                )
                inserted += batch.length
                batch = []
            }

            for await (const row of parseCsv(input)) {
                if (header === null) {
                    const unknown = row.filter((name) => ! known.has(name))

                    if (unknown.length > 0) {
                        throw new InvalidRequestError(
                            `Unknown or generated columns in CSV header: ${unknown.join(', ')}`,
                        )
                    }

                    header = row
                    continue
                }

                if (row.length === 1 && row[0] === '') {
                    continue
                }

                if (row.length !== header.length) {
                    throw new InvalidRequestError(`CSV row ${inserted + batch.length + 2} has ${row.length} cells`)
                }

                batch.push(row.map((cell) => cell === '' ? null : cell))

                if (batch.length >= 500) {
                    await flush()
                }
            }

            await flush()
            await connection.commit()

            return inserted
        } catch (error) {
            await connection.rollback()
            throw error
        }
    })
}
