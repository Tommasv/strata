import type { MetricKind, StatusMetric } from './types.js'

export type Counters = Map<string, number>

export const ratio = (part: number, whole: number): number | null => whole > 0 ? (part / whole) * 100 : null

const metric = (
    key: string,
    label: string,
    value: number | null,
    kind: MetricKind,
    detail: string | null = null,
    warning = false,
): StatusMetric => ({
    key,
    label,
    value,
    kind,
    detail,
    warning,
})

export const numeric = (rows: Array<{
    name: string
    value: unknown
}>): Counters => new Map(rows.flatMap((row) => {
    const value = Number(row.value)

    return row.value === null || row.value === '' || Number.isNaN(value) ? [] : [[row.name.toLowerCase(), value]]
}))

export const mariadbMetrics = (status: Counters, variables: Counters): StatusMetric[] => {
    const of = (map: Counters, name: string): number => map.get(name) ?? 0
    const uptime = of(status, 'uptime')
    const connected = of(status, 'threads_connected')
    const maxConnections = of(variables, 'max_connections')
    const usage = ratio(connected, maxConnections)
    const requests = of(status, 'innodb_buffer_pool_read_requests')
    const hits = ratio(requests - of(status, 'innodb_buffer_pool_reads'), requests)
    const diskTables = ratio(of(status, 'created_tmp_disk_tables'), of(status, 'created_tmp_tables'))

    return [
        metric('uptime', 'Uptime', uptime, 'seconds'),
        metric('connections', 'Connections', connected, 'count',
            `of ${maxConnections} allowed, peak ${of(status, 'max_used_connections')}`, (usage ?? 0) >= 80),
        metric('queries', 'Queries per second', uptime > 0 ? of(status, 'questions') / uptime : null, 'rate',
            `${of(status, 'questions').toLocaleString('en')} since start`),
        metric('slow', 'Slow queries', of(status, 'slow_queries'), 'count',
            `longer than ${of(variables, 'long_query_time')} s`),
        metric('cache', 'Buffer pool hit rate', hits, 'percent',
            `pool size ${Math.round(of(variables, 'innodb_buffer_pool_size') / 1048576)} MB`
            + (hits === null ? ', not counted by this server' : ''),
            hits !== null && hits < 95),
        metric('disk-tables', 'Temporary tables on disk', diskTables, 'percent',
            `${of(status, 'created_tmp_disk_tables').toLocaleString('en')} of `
            + `${of(status, 'created_tmp_tables').toLocaleString('en')}`, diskTables !== null && diskTables > 25),
        metric('aborted', 'Aborted connections', of(status, 'aborted_connects'), 'count', 'failed logins and timeouts'),
        metric('traffic', 'Traffic', of(status, 'bytes_received') + of(status, 'bytes_sent'), 'bytes',
            'received and sent'),
    ]
}

export const postgresMetrics = (
    totals: Counters,
    settings: Counters,
    uptime: number,
    statsSeconds: number,
    connected: number,
): StatusMetric[] => {
    const of = (map: Counters, name: string): number => map.get(name) ?? 0
    const maxConnections = of(settings, 'max_connections')
    const usage = ratio(connected, maxConnections)
    const hits = ratio(of(totals, 'blks_hit'), of(totals, 'blks_hit') + of(totals, 'blks_read'))
    const transactions = of(totals, 'xact_commit') + of(totals, 'xact_rollback')
    const rollbacks = ratio(of(totals, 'xact_rollback'), transactions)

    return [
        metric('uptime', 'Uptime', uptime, 'seconds'),
        metric('connections', 'Connections', connected, 'count', `of ${maxConnections} allowed`, (usage ?? 0) >= 80),
        metric('transactions', 'Transactions per second', statsSeconds > 0 ? transactions / statsSeconds : null,
            'rate', `${transactions.toLocaleString('en')} since statistics reset`),
        metric('cache', 'Cache hit rate', hits, 'percent',
            `shared buffers ${Math.round(of(settings, 'shared_buffers') * 8 / 1024)} MB`, hits !== null && hits < 95),
        metric('rollbacks', 'Rolled back', rollbacks, 'percent',
            `${of(totals, 'xact_rollback').toLocaleString('en')} transactions`, rollbacks !== null && rollbacks > 10),
        metric('deadlocks', 'Deadlocks', of(totals, 'deadlocks'), 'count', null, of(totals, 'deadlocks') > 0),
        metric('temp', 'Temporary files', of(totals, 'temp_bytes'), 'bytes',
            `${of(totals, 'temp_files').toLocaleString('en')} files`),
        metric('conflicts', 'Replication conflicts', of(totals, 'conflicts'), 'count'),
    ]
}
