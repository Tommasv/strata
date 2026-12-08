import { readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { createConnection, type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import { probeCases, template, type ProbeCase } from './ddl-cases.js'

const host = process.env.PROBE_DB_HOST ?? 'probe-db'
const rows = Number(process.env.PROBE_ROWS ?? 400000)
const output = process.env.PROBE_OUTPUT ?? 'docs/ddl-probe/result.json'
const only = process.env.PROBE_ONLY?.split(',') ?? null

type Algorithm = 'INSTANT' | 'NOCOPY' | 'INPLACE' | 'COPY'

type Lock = 'NONE' | 'SHARED' | 'EXCLUSIVE' | 'DEFAULT'

type Outcome = {
    id: string
    alter: string
    algorithm: Algorithm | null
    lock: Lock | null
    refused: Record<string, string>
    defaultMs: number | null
    rebuilt: boolean | null
    writesWaited: boolean | null
    insertMs: number | null
    error: string | null
}

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
})

const connect = async (): Promise<Connection> => {
    for (let attempt = 0; ; attempt++) {
        try {
            return await createConnection({
                host,
                user: 'root',
                database: 'probe',
                multipleStatements: false,
            })
        } catch (failure) {
            if (attempt > 60) {
                throw failure
            }

            await sleep(1000)
        }
    }
}

const scalar = async (connection: Connection, sql: string): Promise<unknown> => {
    const [result] = await connection.query<RowDataPacket[]>(sql)

    return Object.values(result[0] ?? {})[0] ?? null
}

const tableId = async (connection: Connection, mysql: boolean): Promise<number | null> => {
    const sql = mysql
        ? 'SELECT TABLE_ID FROM information_schema.INNODB_TABLES WHERE NAME = \'probe/t\''
        : 'SELECT TABLE_ID FROM information_schema.INNODB_SYS_TABLES WHERE NAME = \'probe/t\''
    const value = await scalar(connection, sql).catch(() => null)

    return value === null ? null : Number(value)
}

const prepare = async (connection: Connection, probe: ProbeCase): Promise<void> => {
    await connection.query('SET SESSION foreign_key_checks = 1')
    await connection.query('DROP TABLE IF EXISTS t, t_renamed')
    await connection.query('CREATE TABLE t LIKE tpl')
    await connection.query('INSERT INTO t SELECT * FROM tpl')

    for (const sql of probe.setup ?? []) {
        await connection.query(sql)
    }

    for (const sql of probe.session ?? []) {
        await connection.query(sql)
    }
}

const attempt = async (connection: Connection, probe: ProbeCase, hints: string): Promise<string | null> => {
    await prepare(connection, probe)

    try {
        await connection.query(`ALTER TABLE t ${probe.alter}${hints}`)

        return null
    } catch (failure) {
        return (failure as Error).message
    }
}

const runCase = async (
    connection: Connection,
    writer: Connection,
    probe: ProbeCase,
    algorithms: Algorithm[],
    mysql: boolean,
): Promise<Outcome> => {
    const outcome: Outcome = {
        id: probe.id,
        alter: probe.alter,
        algorithm: null,
        lock: null,
        refused: {},
        defaultMs: null,
        rebuilt: null,
        writesWaited: null,
        insertMs: null,
        error: null,
    }

    for (const algorithm of algorithms) {
        const error = await attempt(connection, probe, `, ALGORITHM=${algorithm}`)

        if (error === null) {
            outcome.algorithm = algorithm
            break
        }

        outcome.refused[algorithm] = error
    }

    if (outcome.algorithm === null) {
        outcome.error = Object.values(outcome.refused).at(-1) ?? 'refused'

        return outcome
    }

    for (const lock of ['NONE', 'SHARED', 'EXCLUSIVE', 'DEFAULT'] as Lock[]) {
        const error = await attempt(connection, probe, `, ALGORITHM=${outcome.algorithm}, LOCK=${lock}`)

        if (error === null) {
            outcome.lock = lock
            break
        }

        outcome.refused[`LOCK=${lock}`] = error
    }

    await prepare(connection, probe)
    const before = await tableId(connection, mysql)
    const started = performance.now()
    let alterEnd = 0
    const alter = connection.query<ResultSetHeader>(`ALTER TABLE t ${probe.alter}`).then(() => {
        alterEnd = performance.now()
    })
    await sleep(50)
    const insertStart = performance.now()
    let insertEnd = 0
    await writer.query('INSERT INTO t (a, b, c, h, created) VALUES (1, \'w\', \'w\', ?, NOW())',
        [`w${Date.now() % 1000000}`]).catch(() => null).finally(() => {
        insertEnd = performance.now()
    })
    await alter
    outcome.defaultMs = Math.round(alterEnd - started)
    outcome.insertMs = Math.round(insertEnd - insertStart)
    outcome.writesWaited = outcome.defaultMs < 200 ? null : insertEnd >= alterEnd - 5
    const after = await tableId(connection, mysql)
    outcome.rebuilt = before === null || after === null ? null : before !== after

    return outcome
}

const main = async (): Promise<void> => {
    const connection = await connect()
    const writer = await connect()
    const version = String(await scalar(connection, 'SELECT VERSION()'))
    const mysql = ! version.includes('MariaDB')
    await connection.query('SET SESSION sql_mode = \'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION\'')
    await writer.query('SET SESSION innodb_lock_wait_timeout = 120')
    await connection.query('DROP TABLE IF EXISTS t, t_renamed, tpl, parent, digits')
    await connection.query('CREATE TABLE digits (n INT NOT NULL PRIMARY KEY)')
    await connection.query('INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)')
    await connection.query('CREATE TABLE parent (id INT UNSIGNED NOT NULL PRIMARY KEY) ENGINE=InnoDB')
    await connection.query(`INSERT INTO parent SELECT d1.n + d2.n * 10 + d3.n * 100 + 1
        FROM digits d1, digits d2, digits d3`)
    await connection.query(template)
    const filled = performance.now()
    await connection.query(`INSERT INTO tpl (a, b, c, d, e, f, g, h, created)
        SELECT n % 1000, CONCAT('name', n), CONCAT('city', n % 500), REPEAT('lorem ', n % 20), n / 100,
            IF(n % 2 = 0, 'x', 'y'), IF(n % 3 = 0, NULL, n % 1000 + 1), IF(n % 5 = 0, NULL, CONCAT('h', n)),
            NOW() - INTERVAL n MINUTE
        FROM (
            SELECT d1.n + d2.n * 10 + d3.n * 100 + d4.n * 1000 + d5.n * 10000 + d6.n * 100000 AS n
            FROM digits d1, digits d2, digits d3, digits d4, digits d5, digits d6
        ) seq
        WHERE n < ${rows}`)
    const fillMs = Math.round(performance.now() - filled)
    await connection.query('ANALYZE TABLE tpl')
    const [size] = await connection.query<RowDataPacket[]>(`SELECT DATA_LENGTH + INDEX_LENGTH AS bytes
        FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'probe' AND TABLE_NAME = 'tpl'`)
    const algorithms: Algorithm[] = mysql ? ['INSTANT', 'INPLACE', 'COPY'] : ['INSTANT', 'NOCOPY', 'INPLACE', 'COPY']
    const outcomes: Outcome[] = []

    for (const probe of probeCases.filter((item) => only === null || only.includes(item.id))) {
        const outcome = await runCase(connection, writer, probe, algorithms, mysql)
        outcomes.push(outcome)
        console.log(`${probe.id.padEnd(32)} ${String(outcome.algorithm).padEnd(8)} ${String(outcome.lock).padEnd(9)} `
            + `${String(outcome.defaultMs).padStart(6)} ms  rebuilt=${outcome.rebuilt}  `
            + `writesWaited=${outcome.writesWaited}${outcome.error === null ? '' : `  ${outcome.error}`}`)
    }

    await connection.query('DROP TABLE IF EXISTS t, t_renamed')
    const merged = process.env.PROBE_MERGE === '1'
        ? [
            ...(JSON.parse(await readFile(output, 'utf8')) as {
                cases: Outcome[]
            }).cases.filter((item) => ! outcomes.some((outcome) => outcome.id === item.id)),
            ...outcomes,
        ].sort((a, b) => probeCases.findIndex((item) => item.id === a.id) - probeCases.findIndex((item) =>
            item.id === b.id))
        : outcomes
    await writeFile(output, `${JSON.stringify({
        server: version,
        flavor: mysql ? 'mysql' : 'mariadb',
        rows,
        tableBytes: Number(size[0].bytes),
        fillMs,
        measuredAt: new Date().toISOString().slice(0, 10),
        cases: merged,
    }, null, 4)}\n`)
    await connection.end()
    await writer.end()
}

await main()
