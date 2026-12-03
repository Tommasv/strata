import { describe, expect, it } from 'vitest'
import { mariadbMetrics, numeric, postgresMetrics, ratio } from '../../src/drivers/serverStatus.js'

const counters = (values: Record<string, number | string | null>) => numeric(Object.entries(values)
    .map(([name, value]) => ({
        name,
        value,
    })))

describe('server status', () => {
    it('keeps only numeric values under lower case names', () => {
        expect([...counters({
            Uptime: '120',
            Ssl_cipher: '',
            Rpl_status: 'AUTH_MASTER',
            Missing: null,
        })]).toEqual([['uptime', 120]])
    })

    it('computes a ratio only for a non-empty whole', () => {
        expect(ratio(1, 4)).toBe(25)
        expect(ratio(1, 0)).toBeNull()
    })

    it('derives MariaDB metrics and warnings', () => {
        const metrics = mariadbMetrics(counters({
            Uptime: 100,
            Threads_connected: 90,
            Max_used_connections: 95,
            Questions: 2500,
            Slow_queries: 3,
            Innodb_buffer_pool_read_requests: 1000,
            Innodb_buffer_pool_reads: 100,
            Created_tmp_tables: 10,
            Created_tmp_disk_tables: 1,
            Bytes_received: 1000,
            Bytes_sent: 24,
        }), counters({
            max_connections: 100,
            long_query_time: 2,
            innodb_buffer_pool_size: 134217728,
        }))
        const byKey = new Map(metrics.map((metric) => [metric.key, metric]))

        expect(byKey.get('connections')).toMatchObject({
            value: 90,
            warning: true,
            detail: 'of 100 allowed, peak 95',
        })
        expect(byKey.get('queries')?.value).toBe(25)
        expect(byKey.get('cache')).toMatchObject({
            value: 90,
            warning: true,
            detail: 'pool size 128 MB',
        })
        expect(byKey.get('disk-tables')).toMatchObject({
            value: 10,
            warning: false,
        })
        expect(byKey.get('traffic')?.value).toBe(1024)
    })

    it('leaves rates empty before any work was counted', () => {
        const metrics = mariadbMetrics(counters({}), counters({}))

        expect(metrics.find((metric) => metric.key === 'queries')?.value).toBeNull()
        expect(metrics.find((metric) => metric.key === 'cache')).toMatchObject({
            value: null,
            detail: 'pool size 0 MB, not counted by this server',
        })
        expect(metrics.every((metric) => ! metric.warning)).toBe(true)
    })

    it('derives PostgreSQL metrics from database totals', () => {
        const metrics = postgresMetrics(counters({
            xact_commit: 90,
            xact_rollback: 10,
            blks_hit: 99,
            blks_read: 1,
            deadlocks: 1,
            temp_bytes: 2048,
            temp_files: 2,
        }), counters({
            max_connections: 100,
            shared_buffers: 16384,
        }), 500, 50, 3)
        const byKey = new Map(metrics.map((metric) => [metric.key, metric]))

        expect(byKey.get('uptime')?.value).toBe(500)
        expect(byKey.get('transactions')?.value).toBe(2)
        expect(byKey.get('cache')).toMatchObject({
            value: 99,
            warning: false,
            detail: 'shared buffers 128 MB',
        })
        expect(byKey.get('rollbacks')).toMatchObject({
            value: 10,
            warning: false,
        })
        expect(byKey.get('deadlocks')?.warning).toBe(true)
        expect(byKey.get('connections')?.detail).toBe('of 100 allowed')
    })
})
