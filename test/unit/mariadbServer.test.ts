import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import type { ConnectionConfig } from '../../src/config.js'
import { select, type Client } from '../../src/drivers/mariadb/client.js'

const clientFor = (version: string) => {
    const queries: string[] = []
    const pool = {
        query: async (sql: string) => {
            queries.push(sql)

            return [sql.includes('VERSION()')
                ? [
                    {
                        version,
                    },
                ]
                : [
                    {
                        name: 'shop',
                    },
                ]]
        },
    }
    const client: Client = {
        config: {} as ConnectionConfig,
        pool: pool as unknown as Pool,
        threadIds: new Set(),
        server: null,
    }

    return {
        client,
        queries,
    }
}

describe('MariaDB server check', () => {
    it('refuses a MySQL server with a clear message', async () => {
        const { client } = clientFor('8.4.7')

        await expect(select(client, 'SELECT 1')).rejects.toThrow('This server runs MySQL 8.4.7. Strata supports '
            + 'MariaDB, PostgreSQL and SQLite; MySQL is not supported yet')
    })

    it('checks a MariaDB server once and then runs the queries', async () => {
        const { client, queries } = clientFor('10.11.6-MariaDB-ubu2204')

        expect(await select(client, 'SHOW DATABASES')).toEqual([
            {
                name: 'shop',
            },
        ])
        await select(client, 'SHOW DATABASES')
        expect(queries).toEqual(['SELECT VERSION() AS version', 'SHOW DATABASES', 'SHOW DATABASES'])
    })
})
