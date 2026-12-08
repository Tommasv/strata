import { writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { createConnection, type Connection } from 'mysql2/promise'
import { parseConfigDocument } from '../../src/config.js'
import { createClient } from '../../src/drivers/mariadb/client.js'
import { createQueryCollector } from '../../src/queryStats/collector.js'
import { createStore } from '../../src/store.js'

const host = process.env.PROBE_DB_HOST ?? 'probe-db'
const rows = Number(process.env.COLLECT_ROWS ?? 200000)
const seconds = Number(process.env.COLLECT_SECONDS ?? 15)
const workers = Number(process.env.COLLECT_WORKERS ?? 4)
const output = process.env.COLLECT_OUTPUT ?? 'docs/query-collect-overhead.json'

type Mode = {
    name: string
    thresholdMs: number | null
}

const modes: Mode[] = [
    {
        name: 'off',
        thresholdMs: null,
    },
    {
        name: 'collecting slower than 10 ms',
        thresholdMs: 10,
    },
    {
        name: 'collecting every query',
        thresholdMs: 0,
    },
]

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
            })
        } catch (failure) {
            if (attempt > 60) {
                throw failure
            }

            await sleep(1000)
        }
    }
}

const fill = async (connection: Connection): Promise<void> => {
    await connection.query('DROP TABLE IF EXISTS load_orders')
    await connection.query(`CREATE TABLE load_orders (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        customer_id INT UNSIGNED NOT NULL,
        status VARCHAR(16) NOT NULL,
        total DECIMAL(10, 2) NOT NULL,
        created DATETIME NOT NULL,
        KEY idx_customer (customer_id)
    ) ENGINE = InnoDB`)
    await connection.query(`INSERT INTO load_orders (customer_id, status, total, created)
        SELECT seq % 5000, ELT(1 + seq % 4, 'new', 'paid', 'shipped', 'void'), seq % 1000,
            NOW() - INTERVAL seq MINUTE
        FROM seq_1_to_${rows}`)
}

const work = async (deadline: number): Promise<number> => {
    const connection = await connect()
    let done = 0

    try {
        while (performance.now() < deadline) {
            const id = 1 + Math.floor(Math.random() * rows)

            if (done % 10 === 9) {
                await connection.query('SELECT COUNT(*), SUM(total) FROM load_orders WHERE customer_id = ?', [
                    id % 5000,
                ])
            } else if (done % 10 === 8) {
                await connection.query('UPDATE load_orders SET total = total + 1 WHERE id = ?', [id])
            } else {
                await connection.query('SELECT * FROM load_orders WHERE id = ?', [id])
            }

            done++
        }
    } finally {
        await connection.end()
    }

    return done
}

const run = async (): Promise<void> => {
    const admin = await connect()
    await fill(admin)
    const [connection] = parseConfigDocument(`
connections:
    - id: bench
      label: Bench
      host: ${host}
      user: root
      password: ''
      mode: readWrite
`).connections
    const client = createClient(connection)
    const store = createStore(':memory:')
    const collector = createQueryCollector({
        stats: store.queryStats,
        clients: () => new Map([['bench', client]]),
        recording: async () => false,
    })
    const results: Array<{
        mode: string
        round: number
        queriesPerSecond: number
        harvests: number
        harvestMs: number
    }> = []
    const [version] = await admin.query('SELECT VERSION() AS version') as unknown as [Array<{
        version: string
    }>]

    for (const round of [1, 2, 3]) {
        for (const mode of modes) {
            if (mode.thresholdMs !== null) {
                await collector.enable('bench', client, 'probe', mode.thresholdMs)
            }

            const harvests: number[] = []
            const deadline = performance.now() + seconds * 1000
            const harvesting = (async () => {
                while (mode.thresholdMs !== null && performance.now() < deadline) {
                    await sleep(5000)
                    const started = performance.now()
                    await collector.harvest('bench', client)
                    harvests.push(performance.now() - started)
                }
            })()
            const counts = await Promise.all(Array.from({
                length: workers,
            }, () => work(deadline)))
            await harvesting

            if (mode.thresholdMs !== null) {
                await collector.disable('bench', client, 'probe')
            }

            const result = {
                mode: mode.name,
                round,
                queriesPerSecond: Math.round(counts.reduce((total, count) => total + count, 0) / seconds),
                harvests: harvests.length,
                harvestMs: Math.round(harvests.reduce((total, ms) => total + ms, 0) / Math.max(harvests.length, 1)),
            }
            results.push(result)
            console.log(JSON.stringify(result))
        }
    }

    const summary = modes.map((mode) => {
        const rounds = results.filter((result) => result.mode === mode.name)

        return {
            mode: mode.name,
            queriesPerSecond: Math.round(rounds.reduce((total, result) => total + result.queriesPerSecond, 0)
                / rounds.length),
            harvestMs: Math.round(rounds.reduce((total, result) => total + result.harvestMs, 0) / rounds.length),
        }
    })
    console.table(summary)
    await writeFile(output, `${JSON.stringify({
        server: version[0].version,
        rows,
        seconds,
        workers,
        harvestEverySeconds: 5,
        summary,
        results,
    }, null, 4)}\n`)
    await client.pool.end()
    await admin.end()
    store.close()
}

await run()
