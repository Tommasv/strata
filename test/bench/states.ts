import { spawn } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createConnection, type Connection, type RowDataPacket } from 'mysql2/promise'
import { parseConfigDocument } from '../../src/config.js'
import { createApp } from '../../src/http/app.js'
import { createStore } from '../../src/store.js'

const host = process.env.BENCH_DB_HOST ?? 'db'
const database = process.env.BENCH_DATABASE ?? 'bench'
const dataDir = process.env.BENCH_DATA_DIR ?? '/datadir'
const serverPid = process.env.BENCH_SERVER_PID ?? '1'
const output = process.env.BENCH_OUTPUT ?? '/out/results.json'
const copyDatabase = `${database}_copy`
const instantRestoreMiB = Number(process.env.BENCH_INSTANT_MIB ?? 0)
const clockTicks = 100

type Usage = {
    serverCpu: number
    readBytes: number
    writtenBytes: number
    strataCpu: number
    clientCpu: number
}

type Measurement = {
    label: string
    wallSeconds: number
    serverCpuSeconds: number
    strataCpuSeconds: number
    clientCpuSeconds: number
    readMiB: number
    writtenMiB: number
    diskBeforeMiB: number
    diskAfterMiB: number
    diskPeakMiB: number
    tables: Record<string, number>
    note: string
}

type OperationView = {
    id: string
    state: string
    error: string | null
    snapshotId: string | null
    detail: Record<string, unknown>
    progress: {
        step: string
        table: string | null
    } | null
}

type Comparison = {
    table: string
    savedRows: number | null
    currentRows: number | null
    schemaChanged: boolean
}

const mib = (bytes: number): number => Math.round(bytes / 1048576)

const round = (value: number): number => Math.round(value * 100) / 100

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const procFields = async (pid: string): Promise<string[]> => {
    const content = await readFile(`/proc/${pid}/stat`, 'utf8')

    return content.slice(content.lastIndexOf(')') + 2).split(' ')
}

const usage = async (): Promise<Usage> => {
    const server = await procFields(serverPid)
    const self = await procFields('self')
    const io = Object.fromEntries((await readFile(`/proc/${serverPid}/io`, 'utf8')).trim().split('\n')
        .map((line) => line.split(': ')).map(([key, value]) => [key, Number(value)]))
    const cpu = process.cpuUsage()

    return {
        serverCpu: (Number(server[11]) + Number(server[12])) / clockTicks,
        readBytes: io.read_bytes,
        writtenBytes: io.write_bytes,
        strataCpu: (cpu.user + cpu.system) / 1e6,
        clientCpu: (Number(self[13]) + Number(self[14])) / clockTicks,
    }
}

const directorySize = async (path: string): Promise<number> => {
    let total = 0

    for (const entry of await readdir(path, {
        withFileTypes: true,
    })) {
        const full = join(path, entry.name)

        if (entry.isDirectory()) {
            total += await directorySize(full)
        } else if (entry.isFile()) {
            total += (await stat(full)).blocks * 512
        }
    }

    return total
}

const measurements: Measurement[] = []

const measure = async <T>(
    label: string,
    work: (tables: Record<string, number>) => Promise<T>,
    note = '',
): Promise<T> => {
    const tables: Record<string, number> = {}
    const diskBefore = await directorySize(dataDir)
    let diskPeak = diskBefore
    let sampling = true
    const sampler = (async () => {
        while (sampling) {
            diskPeak = Math.max(diskPeak, await directorySize(dataDir))
            await sleep(250)
        }
    })()
    const before = await usage()
    const started = performance.now()
    const result = await work(tables)
    const wall = (performance.now() - started) / 1000
    const after = await usage()
    sampling = false
    await sampler
    const diskAfter = await directorySize(dataDir)
    const measurement: Measurement = {
        label,
        wallSeconds: round(wall),
        serverCpuSeconds: round(after.serverCpu - before.serverCpu),
        strataCpuSeconds: round(after.strataCpu - before.strataCpu),
        clientCpuSeconds: round(after.clientCpu - before.clientCpu),
        readMiB: mib(after.readBytes - before.readBytes),
        writtenMiB: mib(after.writtenBytes - before.writtenBytes),
        diskBeforeMiB: mib(diskBefore),
        diskAfterMiB: mib(diskAfter),
        diskPeakMiB: mib(Math.max(diskPeak, diskAfter)),
        tables,
        note,
    }
    measurements.push(measurement)
    console.log(JSON.stringify(measurement))

    return result
}

const root = (): Promise<Connection> => createConnection({
    host,
    user: 'root',
    password: '',
    multipleStatements: false,
})

const query = async <T = RowDataPacket>(connection: Connection, sql: string, values: unknown[] = []): Promise<T[]> => {
    const [rows] = await connection.query<RowDataPacket[]>(sql, values)

    return rows as T[]
}

const store = createStore(':memory:')
const { app, close } = createApp({
    config: {
        dataDir: '/tmp',
        port: 0,
        listenHost: '127.0.0.1',
        ...parseConfigDocument(`
connections:
    - id: bench
      label: Benchmark
      host: ${host}
      user: root
      password: ''
      mode: readWrite
      writable: ['${database}']
instantRestoreMiB: ${instantRestoreMiB}
`),
    },
    store,
    uiDir: null,
})
await app.listen({
    host: '127.0.0.1',
    port: 0,
})
const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
const statesPath = `/api/c/bench/db/${database}/snapshots`

const call = async <T>(method: 'GET' | 'POST', path: string, body: unknown = {}): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: {
            'content-type': 'application/json',
            'x-strata': '1',
        },
        body: method === 'GET' ? undefined : JSON.stringify(body),
    })

    if (! response.ok) {
        throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`)
    }

    return await response.json() as T
}

const finish = async (operationId: string, tables: Record<string, number>): Promise<OperationView> => {
    let current: string | null = null
    let since = performance.now()

    while (true) {
        const operation = await call<OperationView>('GET', `/api/operations/${operationId}`)
        const table = operation.progress === null ? null : `${operation.progress.step}: ${operation.progress.table}`

        if (table !== current || operation.state !== 'running') {
            const now = performance.now()

            if (current !== null) {
                tables[current] = round((tables[current] ?? 0) + (now - since) / 1000)
            }

            current = table
            since = now
        }

        if (operation.state !== 'running') {
            if (operation.state !== 'done') {
                throw new Error(`Operation ${operationId} ended as ${operation.state}: ${operation.error}`)
            }

            return operation
        }

        await sleep(50)
    }
}

const save = (name: string): Promise<string> => measure(`save ${name}`, async (tables) => {
    const { operationId } = await call<{
        operationId: string
    }>('POST', statesPath, {
        name,
    })

    return String((await finish(operationId, tables)).snapshotId)
})

const restore = (label: string, id: string): Promise<string> => measure(label, async (tables) => {
    const { operationId } = await call<{
        operationId: string
    }>('POST', `${statesPath}/${id}/restore`, {
        confirmText: database,
    })
    const operation = await finish(operationId, tables)

    return String(operation.detail.autoDatabase).replace('__strata_', '')
})

const waitForReadyCopy = (label: string, id: string): Promise<unknown> => measure(label, async () => {
    while (true) {
        const overview = await call<{
            snapshots: Array<{
                id: string
                instant?: boolean
            }>
        }>('GET', statesPath)

        if (overview.snapshots.find((item) => item.id === id)?.instant === true) {
            return
        }

        await sleep(100)
    }
}, 'background copy that makes the next restore of this state instant')

const compare = (label: string, id: string): Promise<Comparison[]> => measure(label, () =>
    call<Comparison[]>('GET', `${statesPath}/${id}/compare`))

const remove = (label: string, id: string): Promise<unknown> => measure(label, () =>
    call('POST', `${statesPath}/${id}/delete`, {
        confirmed: true,
    }))

const run = (command: string, args: string[], countOutput: boolean): Promise<number> =>
    new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            stdio: ['ignore', countOutput ? 'pipe' : 'ignore', 'inherit'],
        })
        let bytes = 0
        child.stdout?.on('data', (chunk: Buffer) => {
            bytes += chunk.length
        })
        child.on('error', reject)
        child.on('close', (code) => code === 0 ? resolve(bytes) : reject(new Error(`${command} exited with ${code}`)))
    })

const dumpArguments = [
    '-h',
    host,
    '-u',
    'root',
    '--single-transaction',
    '--quick',
    '--routines',
    '--triggers',
    '--events',
    '--hex-blob',
    '--skip-lock-tables',
    database,
]

const splitCreate = (createSql: string, table: string): {
    bare: string
    additions: string[]
} => {
    const lines = createSql.split('\n')
    const body = lines.slice(1, -1).map((line) => line.trim().replace(/,$/, ''))
    const deferred = body.filter((line) => /^(UNIQUE KEY|KEY|FULLTEXT KEY|CONSTRAINT)/.test(line))
    const kept = body.filter((line) => ! deferred.includes(line))

    return {
        bare: `${lines[0]}\n  ${kept.join(',\n  ')}\n${lines[lines.length - 1]}`,
        additions: deferred.map((line) => `ALTER TABLE \`${table}\` ADD ${line}`),
    }
}

const copyExperiment = async (connection: Connection, table: string): Promise<void> => {
    const [create] = await query<Record<string, string>>(connection, `SHOW CREATE TABLE \`${database}\`.\`${table}\``)
    const createSql = create['Create Table']
    const { bare, additions } = splitCreate(createSql, table)
    await query(connection, `CREATE DATABASE \`${copyDatabase}\``)
    await query(connection, `USE \`${copyDatabase}\``)
    await query(connection, createSql)
    await measure(`copy ${table} with all indexes`, () =>
        query(connection, `INSERT INTO \`${table}\` SELECT * FROM \`${database}\`.\`${table}\``),
    'INSERT … SELECT into the full table definition, as save and restore do today')
    await query(connection, `DROP TABLE \`${table}\``)
    await query(connection, bare)
    await measure(`copy ${table}, then add indexes`, async (tables) => {
        let started = performance.now()
        await query(connection, `INSERT INTO \`${table}\` SELECT * FROM \`${database}\`.\`${table}\``)
        tables['copy rows'] = round((performance.now() - started) / 1000)

        for (const statement of additions) {
            started = performance.now()
            await query(connection, statement)
            tables[statement.replace(/^ALTER TABLE `[^`]+` ADD /, '').replace(/ \(.*$/, '')] =
                round((performance.now() - started) / 1000)
        }
    }, 'INSERT … SELECT into the table with only its primary key, then ALTER TABLE … ADD per index')
    await query(connection, `DROP DATABASE \`${copyDatabase}\``)
}

const connection = await root()

try {
    for (const statement of [
        'SET SESSION foreign_key_checks = 0',
        'SET SESSION unique_checks = 0',
        'SET SESSION max_statement_time = 0',
    ]) {
        await query(connection, statement)
    }

    const [server] = await query<{
        version: string
        bufferPool: string
        logFile: string
        flush: string
    }>(connection, `
        SELECT VERSION() AS version, @@innodb_buffer_pool_size AS bufferPool,
            @@innodb_log_file_size AS logFile, @@innodb_flush_log_at_trx_commit AS flush
    `)
    const shape = await query<{
        name: string
        dataMiB: string
        indexMiB: string
    }>(connection, `
        SELECT TABLE_NAME AS name, ROUND(DATA_LENGTH / 1048576) AS dataMiB, ROUND(INDEX_LENGTH / 1048576) AS indexMiB
        FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME
    `, [database])
    const rows: Record<string, number> = {}

    for (const table of shape) {
        const [count] = await query<{
            total: number
        }>(connection, `SELECT COUNT(*) AS total FROM \`${database}\`.\`${table.name}\``)
        rows[table.name] = Number(count.total)
    }

    const first = await save('A')

    if (instantRestoreMiB > 0) {
        await waitForReadyCopy('ready copy of A', first)
    }

    await measure('change data between A and B', async () => {
        await query(connection, `UPDATE \`${database}\`.orders SET status = 'archived' WHERE id % 10 = 0`)
        await query(connection, `DELETE FROM \`${database}\`.events WHERE id % 5 = 0`)
        await query(connection, `DELETE FROM \`${database}\`.order_items WHERE order_id % 7 = 0`)
    }, 'not a state operation; makes B differ from A')
    const second = await save('B')

    if (instantRestoreMiB > 0) {
        await waitForReadyCopy('ready copy of B', second)
    }

    const comparison = await compare('compare A with current data', first)
    const autoFirst = await restore('restore A', first)
    const autoSecond = await restore('switch to B', second)

    if (instantRestoreMiB > 0) {
        await waitForReadyCopy('ready copy of A again', first)
    }

    const autoThird = await restore('switch back to A', first)
    const check = await call<Comparison[]>('GET', `${statesPath}/${first}/compare`)
    const mismatches = check.filter((item) => item.savedRows !== item.currentRows || item.schemaChanged)
    await remove('delete state B', second)
    await remove('delete auto-save before restoring A', autoFirst)

    for (const id of [autoSecond, autoThird, first]) {
        await call('POST', `${statesPath}/${id}/delete`, {
            confirmed: true,
        })
    }

    await copyExperiment(connection, 'events')
    await copyExperiment(connection, 'order_items')

    const dumpBytes = await measure('mariadb-dump to /dev/null', () => run('mariadb-dump', dumpArguments, true))
    await query(connection, `CREATE DATABASE \`${copyDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await measure('mariadb-dump | mariadb', () => run('sh', [
        '-c',
        `mariadb-dump ${dumpArguments.join(' ')} | mariadb -h ${host} -u root ${copyDatabase}`,
    ], false))
    await measure('drop the imported copy', () => query(connection, `DROP DATABASE \`${copyDatabase}\``))

    const result = {
        server,
        rows,
        shape,
        dumpMiB: mib(dumpBytes),
        comparison,
        restoredMatchesA: mismatches.length === 0,
        mismatches,
        measurements,
    }
    await writeFile(output, `${JSON.stringify(result, null, 4)}\n`)
    console.log(`Wrote ${output}`)
} finally {
    await connection.end()
    await close()
    store.close()
}
