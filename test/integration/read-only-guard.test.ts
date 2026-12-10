import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseConfigDocument } from '../../src/config.js'
import { dropDatabase, headers, host, query, sqliteDirectory, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_guard'
const scratch = 'strata_it_guard_scratch'
const sqliteFile = join(sqliteDirectory, `${database}.sqlite`)
const context = testApp({
    connections: parseConfigDocument(`
connections:
    - id: maria
      label: MariaDB read only
      host: ${host}
      user: root
      password: ''
      mode: readOnly
    - id: maria-rw
      label: MariaDB writable elsewhere
      host: ${host}
      user: root
      password: ''
      mode: readWrite
      writable: ['strata_it_guard_scratch']
    - id: pg
      label: PostgreSQL read only
      engine: postgres
      host: ${pgHost}
      user: postgres
      password: ''
      mode: readOnly
    - id: lite
      label: SQLite read only
      engine: sqlite
      path: ${sqliteDirectory}
      mode: readOnly
    - id: lite-rw
      label: SQLite writable
      engine: sqlite
      path: ${sqliteDirectory}
      mode: readWrite
      writable: ['strata_it_*']
`).connections,
})

const post = (url: string, payload: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload,
})

const run = (connection: string, sql: string, extra: Record<string, unknown> = {}) =>
    post(`/api/c/${connection}/db/${database}/query`, {
        sql,
        ...extra,
    })

const victimRows = async (): Promise<number> => Number((await query<{
    total: number
}>(`SELECT COUNT(*) AS total FROM ${database}.victim`))[0].total)

const pgVictimRows = async (): Promise<number> => Number((await pgQuery<{
    total: string
}>('SELECT count(*) AS total FROM victim', [], database))[0].total)

beforeAll(async () => {
    await dropDatabase(database)
    await dropDatabase(scratch)
    await query(`CREATE DATABASE ${database}`)
    await query(`CREATE DATABASE ${scratch}`)
    await query(`CREATE TABLE ${scratch}.notes (id INT PRIMARY KEY)`)
    await query(`CREATE TABLE ${database}.victim (id INT PRIMARY KEY)`)
    await query(`INSERT INTO ${database}.victim VALUES (1), (2), (3)`)
    await query(`CREATE FUNCTION ${database}.bump() RETURNS INT MODIFIES SQL DATA BEGIN
        INSERT INTO ${database}.victim SELECT MAX(id) + 1 FROM ${database}.victim; RETURN 1; END`)
    await createPgDatabase(database)
    await pgQuery('CREATE TABLE victim (id int PRIMARY KEY); INSERT INTO victim VALUES (1), (2), (3)', [], database)
    mkdirSync(sqliteDirectory, {
        recursive: true,
    })
    rmSync(sqliteFile, {
        force: true,
    })
    const lite = new Database(sqliteFile)
    lite.exec('CREATE TABLE victim (id INTEGER PRIMARY KEY); INSERT INTO victim VALUES (1), (2), (3);')
    lite.close()
})

afterAll(async () => {
    await context.close()
    await query('SELECT RELEASE_ALL_LOCKS()')
    await dropDatabase(database)
    await dropDatabase(scratch)
    await dropPgDatabase(database)
    rmSync(sqliteFile, {
        force: true,
    })
})

describe('MariaDB read-only account', () => {
    it.each([
        '/*M!100000 CREATE OR REPLACE TABLE victim */ SELECT 1',
        '/*!50000 DROP TABLE victim -- */ SELECT 1',
        'SELECT 1 /*M!100000 INTO OUTFILE \'/tmp/strata-guard-1\' */',
        'SELECT 1 /*!50000 INTO*/ OUTFILE \'/tmp/strata-guard-2\'',
        'SELECT 1 INTO/*!*/OUTFILE \'/tmp/strata-guard-3\'',
        'SELECT GET_LOCK(\'strata-guard\', 0)',
        'SELECT LOAD_FILE(\'/etc/hostname\')',
    ])('refuses %s', async (sql) => {
        const response = await run('maria', sql, {
            confirmed: true,
            confirmText: database,
        })

        expect(response.statusCode).toBe(403)
        expect(await victimRows()).toBe(3)
    })

    it('keeps stored functions from writing during a read', async () => {
        const [result] = (await run('maria', 'SELECT bump()')).json()

        expect(result.error).toContain('READ ONLY')
        expect(await victimRows()).toBe(3)
    })

    it('does not let EXPLAIN in the advisor run functions that write', async () => {
        const response = await post(`/api/c/maria/db/${database}/advisor`, {
            sql: 'SELECT * FROM (SELECT bump() AS b) AS x',
        })

        expect(response.statusCode).not.toBe(200)
        expect(await victimRows()).toBe(3)
    })

    it('does not measure a SELECT that writes a file', async () => {
        const response = await post(`/api/c/maria/db/${database}/advisor`, {
            sql: 'SELECT 1 INTO OUTFILE \'/tmp/strata-guard-4\'',
            analyze: true,
        })
        const [file] = await query<{
            content: string | null
        }>('SELECT LOAD_FILE(\'/tmp/strata-guard-4\') AS content')

        expect(response.statusCode).not.toBe(200)
        expect(file.content).toBeNull()
    })

    it('refuses to explain changes and still explains reads', async () => {
        const change = await post(`/api/c/maria/db/${database}/advisor`, {
            sql: 'UPDATE victim SET id = id + 10 WHERE id = 1',
        })
        const read = await post(`/api/c/maria/db/${database}/advisor`, {
            sql: 'SELECT * FROM victim WHERE id = 1',
            analyze: true,
        })

        expect(change.statusCode).toBe(403)
        expect(read.statusCode).toBe(200)
        expect(read.json().analyze.resultRows).toBe(1)
    })

})

describe('MariaDB writer limited to some databases', () => {
    const write = (sql: string) => post(`/api/c/maria-rw/db/${scratch}/query`, {
        sql,
        confirmText: scratch,
    })

    it.each([
        'CREATE OR REPLACE TABLE victim SELECT 1',
        '/*M!100000 CREATE OR REPLACE TABLE victim */ SELECT 1',
        'CREATE INDEX strata_guard ON victim (id)',
    ])('refuses %s in a database outside the writable list', async (sql) => {
        const response = await write(sql.replace('victim', `${database}.victim`))

        expect(response.statusCode).toBe(403)
        expect(await victimRows()).toBe(3)
    })

    it('can still write to its own database after reads', async () => {
        for (let index = 0; index < 5; index++) {
            await write('SELECT 1')
        }

        const [result] = (await write('INSERT INTO notes VALUES (1)')).json()

        expect(result.error).toBeNull()
        expect(result.affectedRows).toBe(1)
    })
})

describe('PostgreSQL read-only account', () => {
    it.each([
        'SELECT 1 AS ž$a$; COMMIT; DROP TABLE victim; SELECT 1 AS x$a$',
        'SELECT "pg_advisory_lock"(42)',
        'SELECT pg_advisory_lock/* /* nested */ */(42)',
        'SELECT U&"pg_advisory_lock"(42)',
        'SELECT query_to_xml(\'select 1\', true, false, \'\')',
    ])('refuses or contains %s', async (sql) => {
        const response = await run('pg', sql, {
            confirmed: true,
            confirmText: database,
        })
        const [locks] = await pgQuery<{
            total: string
        }>('SELECT count(*) AS total FROM pg_locks WHERE locktype = \'advisory\'')

        expect(response.statusCode === 403 || response.json().some((result: {
            error: string | null
        }) => result.error !== null)).toBe(true)
        expect(await pgVictimRows()).toBe(3)
        expect(Number(locks.total)).toBe(0)
    })

    it('does not let the advisor run more than one statement', async () => {
        await post(`/api/c/pg/db/${database}/advisor`, {
            sql: 'SELECT 1 AS ž$a$; COMMIT; DROP TABLE victim; SELECT 1 AS x$a$',
            analyze: true,
        })

        expect(await pgVictimRows()).toBe(3)
    })

    it('still runs reads', async () => {
        const [result] = (await run('pg', 'SELECT count(*) AS total FROM victim')).json()

        expect(result.rows[0].total).toBe('3')
    })
})

describe('SQLite', () => {
    it('refuses writes from a read-only account', async () => {
        const response = await run('lite', 'DELETE FROM victim', {
            confirmText: database,
        })

        expect(response.statusCode).toBe(403)
    })

    it('refuses VACUUM INTO across lines', async () => {
        const response = await run('lite-rw', 'VACUUM\nINTO \'/tmp/strata-guard.sqlite\'', {
            confirmText: database,
        })

        expect(response.statusCode).toBe(403)
        expect(response.json().error).toContain('VACUUM INTO')
    })
})
