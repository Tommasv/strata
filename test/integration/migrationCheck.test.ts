import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CliError, run, type Api } from '../../src/cli.js'
import type { MigrationReport } from '../../src/migrationCheck/analyze.js'
import { createDatabase, dropDatabase, headers, query, testApp } from './helpers.js'

const database = 'strata_it_migration'
const context = testApp()
const folder = mkdtempSync(join(tmpdir(), 'strata-migrations-'))

const check = async (sql: string, server?: string): Promise<MigrationReport> => {
    const response = await context.app.inject({
        method: 'POST',
        url: `/api/c/it/db/${database}/migration-check`,
        headers,
        payload: {
            sources: [{
                file: 'm.sql',
                sql,
            }],
            server,
        },
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

const api: Api = async (method, url, body) => {
    const response = await context.app.inject({
        method,
        url,
        headers,
        payload: body as Record<string, unknown> | undefined,
    })

    if (response.statusCode >= 400) {
        throw new CliError(response.json().error)
    }

    return response.json()
}

const cli = async (...argv: string[]): Promise<{
    lines: string[]
    failed: string | null
}> => {
    const lines: string[] = []

    try {
        await run(argv, api, (line) => {
            lines.push(line)
        })

        return {
            lines,
            failed: null,
        }
    } catch (failure) {
        return {
            lines,
            failed: (failure as Error).message,
        }
    }
}

const columnType = async (table: string, column: string): Promise<string> => (await query<{
    type: string
}>(`SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    AND COLUMN_NAME = ?`, [database, table, column]))[0]?.type ?? ''

beforeAll(async () => {
    await createDatabase(database)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    rmSync(folder, {
        recursive: true,
        force: true,
    })
})

describe('migration check against a real server', () => {
    it('uses the server version and the real table size', async () => {
        const report = await check('ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL DEFAULT 0')
        const [statement] = report.statements

        expect(report.target).toMatchObject({
            flavor: 'mariadb',
            source: 'server',
        })
        expect(report.target.label).toMatch(/^MariaDB 10\.11/)
        expect(statement.effect).toBe('blocking')
        expect(statement.tableRows).toBeGreaterThan(15000)
        expect(statement.tableBytes).toBeGreaterThan(0)
        expect(statement.findings.map((finding) => finding.rule)).toEqual(['blocking-copy'])
    })

    it('follows a given server instead', async () => {
        const report = await check('ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL DEFAULT 0', 'mariadb:11.4')

        expect(report.target.source).toBe('given')
        expect(report.statements[0].effect).toBe('rebuild')
    })

    it('suggests statements the server accepts', async () => {
        const report = await check(`ALTER TABLE customers ADD COLUMN source VARCHAR(20) NULL,
            MODIFY phone VARCHAR(16) NULL;
            ALTER TABLE orders ADD INDEX orders_status (status)`)
        const split = report.statements[0].findings.find((finding) => finding.rule === 'blocking-copy')?.safer ?? ''
        const hinted = report.statements[1].findings.find((finding) => finding.rule === 'missing-hint')?.safer ?? ''
        const statements = [...split.split('\n').slice(1), hinted.split('\n').at(-1) ?? '']
            .filter((sql) => sql.startsWith('ALTER'))

        expect(statements).toEqual([
            'ALTER TABLE `customers` ADD COLUMN source VARCHAR(20) NULL, ALGORITHM=INSTANT;',
            'ALTER TABLE `customers` MODIFY phone VARCHAR(16) NULL;',
            'ALTER TABLE orders ADD INDEX orders_status (status), ALGORITHM=NOCOPY, LOCK=NONE;',
        ])

        for (const sql of statements) {
            await query(`ALTER TABLE \`${database}\`.${sql.slice('ALTER TABLE '.length)}`)
        }

        expect(await columnType('customers', 'phone')).toBe('varchar(16)')
        expect(await columnType('customers', 'source')).toBe('varchar(20)')
    })

    it('refuses other engines and empty input', async () => {
        const empty = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${database}/migration-check`,
            headers,
            payload: {
                sources: [],
            },
        })
        const postgres = await context.app.inject({
            method: 'POST',
            url: '/api/c/pg/db/postgres/migration-check',
            headers,
            payload: {
                sources: [{
                    sql: 'SELECT 1',
                }],
            },
        })
        const server = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${database}/migration-check`,
            headers,
            payload: {
                sources: [{
                    sql: 'SELECT 1',
                }],
                server: 'oracle:19',
            },
        })

        expect(empty.statusCode).toBe(400)
        expect(postgres.statusCode).toBe(400)
        expect(server.statusCode).toBe(400)
    })

    it('runs from the command line with an exit code and JSON', async () => {
        mkdirSync(join(folder, 'structures'), {
            recursive: true,
        })
        writeFileSync(join(folder, 'structures', '2024-02-01-index.sql'), 'ALTER TABLE orders ADD INDEX orders_ref '
            + '(reference), ALGORITHM=NOCOPY, LOCK=NONE;')
        writeFileSync(join(folder, '2024-01-01-channel.sql'), 'ALTER TABLE orders ADD COLUMN channel VARCHAR(20) '
            + 'NOT NULL;')
        const online = await cli('migration-check', database, folder, '--connection', 'it')
        const json = await cli('migration-check', database, folder, '--connection', 'it', '--json')
        const report = JSON.parse(json.lines.join('\n')) as MigrationReport
        const offline = await cli('migration-check', '--server', 'mysql:8.0', join(folder, 'structures'))

        expect(online.failed).toContain('found 0 errors and 1 warnings')
        expect(online.lines.join('\n')).toContain('2024-01-01-channel.sql:1  orders  instant (INSTANT, LOCK=NONE)')
        expect(report.statements.map((statement) => statement.file?.split('/').at(-1))).toEqual([
            '2024-01-01-channel.sql',
            '2024-02-01-index.sql',
        ])
        expect(json.failed).toBe('')
        expect(offline.failed).toBeNull()
        expect(offline.lines[0]).toBe('Checked for MySQL 8.0 (given), without table sizes')
        expect(offline.lines.join('\n')).toContain('in place, writes go on (INPLACE, LOCK=NONE)')
        expect((await cli('migration-check', database, folder, '--connection', 'it', '--fail-on', 'error')).failed)
            .toBeNull()
    })
})
