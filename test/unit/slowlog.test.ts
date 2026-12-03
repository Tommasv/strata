import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseSlowLog } from '../../src/slowlog.js'

const mariadbLog = `/usr/sbin/mariadbd, Version: 10.11.6-MariaDB-log (MariaDB Server). started with:
Tcp port: 3306  Unix socket: /run/mysqld/mysqld.sock
Time                Id Command  Argument
# Time: 241202 10:00:01
# User@Host: shop[shop] @ localhost []
# Thread_id: 5  Schema: shop  QC_hit: No
# Query_time: 1.500000  Lock_time: 0.000100  Rows_sent: 1  Rows_examined: 20000
# Rows_affected: 0  Bytes_sent: 120
use shop;
SET timestamp=1733133601;
SELECT * FROM orders WHERE reference = 'A-1';
# User@Host: shop[shop] @ localhost []
# Thread_id: 5  Schema: shop  QC_hit: No
# Query_time: 0.500000  Lock_time: 0.000100  Rows_sent: 1  Rows_examined: 10000
SET timestamp=1733133602;
SELECT *
FROM orders
WHERE reference = 'B-22';
# Time: 2024-12-02T10:00:05.123456Z
# User@Host: crm[crm] @ localhost []
# Thread_id: 7  Schema: crm  QC_hit: No
# Query_time: 0.250000  Lock_time: 0.000000  Rows_sent: 10  Rows_examined: 10
SET timestamp=1733133605;
UPDATE contacts SET seen = 1 WHERE id IN (1, 2, 3);
`

const postgresLog = `2024-12-02 10:00:01.123 UTC [81] shop@shop LOG:  duration: 1200.500 ms  statement: SELECT *
\tFROM orders WHERE reference = 'A-1'
2024-12-02 10:00:02.000 UTC [81] shop@shop LOG:  duration: 800.000 ms  statement: SELECT * FROM orders
\tWHERE reference = 'Z'
2024-12-02 10:00:03.000 UTC [82] shop@shop LOG:  duration: 3.000 ms  bind S_1: SELECT 1
2024-12-02 10:00:04.000 UTC [82] shop@crm LOG:  duration: 40.000 ms  execute S_1: DELETE FROM contacts WHERE id = $1
2024-12-02 10:00:04.000 UTC [82] shop@crm DETAIL:  parameters: $1 = '5'
2024-12-02 10:00:05.000 UTC [83] shop@shop LOG:  checkpoint starting: time
`

const parse = (text: string | Buffer) => parseSlowLog(Readable.from([Buffer.from(text)]))

describe('slow query log', () => {
    it('groups a MariaDB slow log by query shape and database', async () => {
        const result = await parse(mariadbLog)

        expect(result.format).toBe('mariadb')
        expect(result.total).toBe(3)
        expect(result.groups).toHaveLength(2)
        expect(result.groups[0]).toMatchObject({
            pattern: 'SELECT * FROM orders WHERE reference = ?',
            database: 'shop',
            count: 2,
            totalMs: 2000,
            averageMs: 1000,
            maxMs: 1500,
            rowsExamined: 15000,
            rowsSent: 1,
            sample: 'SELECT * FROM orders WHERE reference = \'A-1\'',
            lastSeen: '2024-12-02 10:00:02',
        })
        expect(result.groups[1]).toMatchObject({
            pattern: 'UPDATE contacts SET seen = ? WHERE id IN (?)',
            database: 'crm',
            count: 1,
        })
    })

    it('reads a gzipped PostgreSQL log with durations', async () => {
        const result = await parse(gzipSync(postgresLog))

        expect(result.format).toBe('postgres')
        expect(result.total).toBe(3)
        expect(result.groups.map((group) => [group.database, group.pattern, group.count])).toEqual([
            ['shop', 'SELECT * FROM orders WHERE reference = ?', 2],
            ['crm', 'DELETE FROM contacts WHERE id = ?', 1],
        ])
        expect(result.groups[0].sample).toBe('SELECT *\nFROM orders WHERE reference = \'A-1\'')
        expect(result.groups[0].maxMs).toBe(1200.5)
    })

    it('reports a file without slow queries', async () => {
        await expect(parse('just some text\nnothing here\n')).resolves.toEqual({
            format: null,
            total: 0,
            groups: [],
        })
    })
})
