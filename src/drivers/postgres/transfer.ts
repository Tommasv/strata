import { spawn } from 'node:child_process'
import { PassThrough, Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { createGunzip, createGzip, createZstdCompress, createZstdDecompress } from 'node:zlib'
import type pg from 'pg'
import { InvalidRequestError } from '../errors.js'
import { parseCsv, peekCompression } from '../mariadb/transfer.js'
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
import { buildWhere, tableNameOf } from './browse.js'
import { inTransaction, serverVersion, withConnection, type PgClient } from './client.js'
import { ScriptGuard, statementTable } from './script.js'
import { defaultSchema, Placeholders, qualify, quote } from './sql.js'

const rawTypes = {
    getTypeParser: () => (value: string) => value,
}

const numericTypes = new Set([21, 23, 26, 700, 701])

const jsonTypes = new Set([114, 3802])

const booleanType = 16

export type RawField = {
    name: string
    dataTypeID: number
}

export const typedValue = (value: string | null, field: RawField): string | number | boolean | null => {
    if (value === null) {
        return null
    }

    if (numericTypes.has(field.dataTypeID)) {
        return Number(value)
    }

    if (field.dataTypeID === booleanType) {
        return value === 't'
    }

    return value
}

export const sqlValue = (value: string | null, field: RawField): string => {
    if (value === null) {
        return 'NULL'
    }

    if (numericTypes.has(field.dataTypeID) && /^-?[\d.eE+-]+$/.test(value)) {
        return value
    }

    if (field.dataTypeID === booleanType) {
        return value === 't' ? 'TRUE' : 'FALSE'
    }

    return `'${value.replaceAll('\'', '\'\'')}'`
}

const csvCell = (value: string | number | boolean | null): string => {
    if (value === null) {
        return ''
    }

    const text = String(value)

    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export const exportRows = (
    client: PgClient,
    database: string,
    structure: TableStructure,
    filters: Filter[],
    rowFormat: RowFormat,
): Readable => {
    const columns = structure.columns.map((column) => column.name)
    const placeholders = new Placeholders()
    const where = buildWhere(filters, new Set(columns), placeholders)
    const name = tableNameOf(structure.table)
    const sql = `SELECT ${columns.map(quote).join(', ')} FROM ${qualify(name)}`
        + (where === '' ? '' : ` WHERE ${where}`)
    const target = name.schema === defaultSchema ? quote(name.table) : qualify(name)
    const output = new PassThrough()
    let first = true

    const encode = (row: Array<string | null>, fields: RawField[]): string => {
        if (rowFormat === 'csv') {
            return `${row.map((value, index) => csvCell(typedValue(value, fields[index]))).join(',')}\n`
        }

        if (rowFormat === 'json') {
            const object = Object.fromEntries(fields.map((field, index) => [
                field.name,
                jsonTypes.has(field.dataTypeID) && row[index] !== null
                    ? JSON.parse(row[index] as string) as unknown
                    : typedValue(row[index], field),
            ]))
            const text = `${first ? '' : ',\n'}${JSON.stringify(object)}`
            first = false

            return text
        }

        return `INSERT INTO ${target} (${columns.map(quote).join(', ')}) VALUES (${row
            .map((value, index) => sqlValue(value, fields[index])).join(', ')});\n`
    }

    void withConnection(client, database, async (connection) => {
        if (rowFormat === 'csv') {
            output.write(`${columns.map(csvCell).join(',')}\n`)
        }

        if (rowFormat === 'json') {
            output.write('[\n')
        }

        await connection.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')

        try {
            await connection.query(`DECLARE strata_export NO SCROLL CURSOR FOR ${sql}`, placeholders.values)

            for (;;) {
                const batch = await connection.query({
                    text: 'FETCH 500 FROM strata_export',
                    rowMode: 'array',
                    types: rawTypes,
                }) as pg.QueryArrayResult<Array<string | null>>

                if (batch.rows.length === 0) {
                    break
                }

                const chunk = batch.rows.map((row) => encode(row, batch.fields)).join('')

                if (! output.write(chunk)) {
                    await new Promise((resolve) => output.once('drain', resolve))
                }
            }
        } finally {
            await connection.query('ROLLBACK')
        }

        if (rowFormat === 'json') {
            output.write('\n]\n')
        }

        output.end()
    }).catch((error: Error) => output.destroy(error))

    return output
}

export const clientEnvironment = (client: PgClient): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    PGPASSWORD: client.config.password,
    PGHOST: client.config.host,
    PGPORT: String(client.config.port),
    PGUSER: client.config.user,
    PGAPPNAME: 'strata',
})

const pattern = (name: string): string => `"${name.replaceAll('"', '""')}"`

export const dumpArguments = (database: string, options: DumpOptions): string[] => [
    '--no-password',
    '--format=plain',
    '--no-owner',
    ...options.content === 'structure' ? ['--schema-only'] : options.content === 'data' ? ['--data-only'] : [],
    ...(options.tables ?? []).map((table) => {
        const name = tableNameOf(table)

        return `--table=${pattern(name.schema)}.${pattern(name.table)}`
    }),
    '--dbname',
    database,
]

export const dumpDatabase = (
    client: PgClient,
    database: string,
    compression: Compression,
    options: DumpOptions = wholeDump,
): Readable => {
    const dump = spawn('pg_dump', dumpArguments(database, options), {
        env: clientEnvironment(client),
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output = new PassThrough()
    let stderr = ''
    dump.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
    })
    dump.on('error', (error) => output.destroy(new Error(`pg_dump could not start: ${error.message}`)))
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
            output.destroy(new Error(`pg_dump failed: ${stderr.trim()}`))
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

const newerSettings = /^SET transaction_timeout = \d+;\r?$/

export const dropNewerSettings = (): Transform => {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    const keep = (lines: string[]): string => lines.filter((line) => ! newerSettings.test(line)).join('\n')

    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            const lines = (pending + decoder.write(chunk)).split('\n')
            pending = lines.pop() ?? ''
            done(null, lines.length === 0 ? '' : `${keep(lines)}\n`)
        },
        flush(done) {
            done(null, keep([pending + decoder.end()]))
        },
    })
}

export const importSql = async (
    client: PgClient,
    database: string,
    input: Readable,
    onProgress: (progress: ImportProgress) => void = () => undefined,
): Promise<ImportResult> => {
    const started = performance.now()
    const { compression, rest } = await peekCompression(input)
    let bytes = 0
    let table: string | null = null
    const seen = new Set<string>()
    const counter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length
            done(null, chunk)
        },
    })
    const guard = new ScriptGuard((statement) => {
        const name = statementTable(statement)

        if (name !== null) {
            table = name
            seen.add(name)
        }

        onProgress({
            bytes,
            table,
            tables: seen.size,
        })
    })
    const child = spawn('psql', [
        '--no-psqlrc',
        '--no-password',
        '--quiet',
        '--single-transaction',
        '--set',
        'ON_ERROR_STOP=1',
        '--dbname',
        database,
    ], {
        env: clientEnvironment(client),
        stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
    })
    const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1)))
    const spawnFailed = new Promise<Error>((resolve) => child.on('error', resolve))
    const decompress = compression === 'gzip'
        ? [createGunzip()]
        : compression === 'zstd' ? [createZstdDecompress()] : []
    const compatible = await serverVersion(client) < 170000 ? [dropNewerSettings()] : []
    let refused: Error | null = null
    guard.on('error', (error) => {
        if (error instanceof InvalidRequestError) {
            refused = error
            child.kill('SIGKILL')
        }
    })
    await pipeline(rest, counter, ...decompress, ...compatible, guard, child.stdin).catch(() => undefined)
    const code = await Promise.race([exited, spawnFailed.then((error) => {
        throw new InvalidRequestError(`psql could not start: ${error.message}`)
    })])

    if (refused !== null) {
        throw refused
    }

    if (code !== 0) {
        throw new InvalidRequestError(`Import failed, nothing was changed: ${stderr.trim()}`)
    }

    return {
        bytes,
        tables: seen.size,
        durationMs: Math.round(performance.now() - started),
    }
}

export const importCsv = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    input: AsyncIterable<Buffer | string>,
): Promise<number> => {
    const known = new Set(structure.columns.filter((column) => ! column.generated).map((column) => column.name))
    const table = qualify(tableNameOf(structure.table))
    let header: string[] | null = null
    let batch: Array<Array<string | null>> = []
    let inserted = 0

    return withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        const flush = async () => {
            if (batch.length === 0 || header === null) {
                return
            }

            const placeholders = new Placeholders()
            const rows = batch.map((row) => `(${row.map((cell) => placeholders.add(cell)).join(', ')})`)
            await connection.query(`INSERT INTO ${table} (${header.map(quote).join(', ')}) VALUES ${rows.join(', ')}`,
                placeholders.values)
            inserted += batch.length
            batch = []
        }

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
                throw new InvalidRequestError(`CSV row ${inserted + batch.length + 2} has ${row.length} cells`)
            }

            batch.push(row.map((cell) => cell === '' ? null : cell))

            if (batch.length * header.length >= 30000 || batch.length >= 500) {
                await flush()
            }
        }

        await flush()

        return inserted
    }))
}
