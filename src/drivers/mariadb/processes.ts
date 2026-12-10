import type { ServerProcess } from '../types.js'
import { select, type Client } from './client.js'

type ProcessRow = {
    ID: number | string
    USER: string | null
    HOST: string | null
    DB: string | null
    COMMAND: string
    TIME: number | string
    STATE: string | null
    INFO: string | null
    TRX_SECONDS: number | string | null
}

type LockWait = {
    waiting: number | string
    blocking: number | string
}

const metadataWait = /waiting for (table )?metadata lock/i

const optional = async <T>(work: () => Promise<T[]>): Promise<T[]> => {
    try {
        return await work()
    } catch {
        return []
    }
}

const rowLockWaits = (client: Client): Promise<LockWait[]> => optional(() => select<LockWait>(client, `
    SELECT r.trx_mysql_thread_id AS waiting, b.trx_mysql_thread_id AS blocking
    FROM information_schema.INNODB_LOCK_WAITS w
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id
    JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id
`))

const metadataLockWaits = (client: Client, waiting: ServerProcess[]): Promise<LockWait[]> => waiting.length === 0
    ? Promise.resolve([])
    : optional(() => select<LockWait>(client, `
        SELECT w.ID AS waiting, h.THREAD_ID AS blocking
        FROM information_schema.PROCESSLIST w
        JOIN information_schema.METADATA_LOCK_INFO h ON h.THREAD_ID <> w.ID
        WHERE w.ID IN (?) AND h.TABLE_SCHEMA = w.DB
            AND (w.INFO LIKE CONCAT('%', h.TABLE_NAME, '%'))
    `, [waiting.map((item) => item.id)]))

export const listProcesses = async (client: Client): Promise<ServerProcess[]> => {
    const rows = await select<ProcessRow>(client, `
        SELECT p.ID, p.USER, p.HOST, p.DB, p.COMMAND, p.TIME, p.STATE, p.INFO,
            TIMESTAMPDIFF(SECOND, t.trx_started, NOW()) AS TRX_SECONDS
        FROM information_schema.PROCESSLIST p
        LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID
        WHERE p.COMMAND NOT IN ('Daemon', 'Binlog Dump') AND p.USER <> 'system user'
        ORDER BY p.ID
    `)
    const processes: ServerProcess[] = rows.map((row) => {
        const id = Number(row.ID)
        const state = row.STATE === '' ? null : row.STATE

        return {
            id,
            user: row.USER ?? '',
            host: row.HOST ?? '',
            database: row.DB,
            command: row.COMMAND,
            state,
            seconds: Number(row.TIME),
            query: row.INFO,
            transactionSeconds: row.TRX_SECONDS === null ? null : Number(row.TRX_SECONDS),
            waiting: state !== null && metadataWait.test(state)
                ? 'metadata lock'
                : state !== null && /lock wait|waiting for .*lock/i.test(state) ? 'lock' : null,
            blockedBy: [],
            blockersGuessed: false,
            own: client.threadIds.has(id),
        }
    })
    const byId = new Map(processes.map((item) => [item.id, item]))

    for (const wait of await rowLockWaits(client)) {
        const waiting = byId.get(Number(wait.waiting))

        if (waiting !== undefined) {
            waiting.waiting = 'row lock'
            waiting.blockedBy = [...new Set([...waiting.blockedBy, Number(wait.blocking)])]
        }
    }

    const metadataWaiting = processes.filter((item) => item.waiting === 'metadata lock')
    const exact = await metadataLockWaits(client, metadataWaiting)

    for (const waiting of metadataWaiting) {
        const known = exact.filter((wait) => Number(wait.waiting) === waiting.id)
            .map((wait) => Number(wait.blocking))

        if (known.length > 0) {
            waiting.blockedBy = [...new Set(known)]

            continue
        }

        const others = processes.filter((item) => item.id !== waiting.id && ! item.own
            && item.waiting !== 'metadata lock')
        const inTransaction = others.filter((item) => item.transactionSeconds !== null)
            .sort((a, b) => (b.transactionSeconds ?? 0) - (a.transactionSeconds ?? 0))
        const sleeping = others.filter((item) => item.command === 'Sleep' && item.seconds >= waiting.seconds)
            .sort((a, b) => b.seconds - a.seconds)

        waiting.blockedBy = (inTransaction.length > 0 ? inTransaction : sleeping).map((item) => item.id)
        waiting.blockersGuessed = waiting.blockedBy.length > 0
    }

    return processes
}

export const killProcess = async (client: Client, id: number, connection: boolean): Promise<void> => {
    await select(client, `KILL ${connection ? 'CONNECTION' : 'QUERY'} ?`, [id])
}
