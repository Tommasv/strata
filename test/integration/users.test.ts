import { createConnection } from 'mysql2/promise'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, host, query, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_users'
const user = 'strata_it_user'
const context = testApp()

type User = {
    name: string
    host: string | null
    own: boolean
    superuser: boolean
    databases: Array<{
        database: string
        level: string
        privileges: string[]
    }>
    grants: string[]
}

const post = (connection: string, payload: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url: `/api/c/${connection}/server/users`,
    headers,
    payload,
})

const users = async (connection: string): Promise<User[]> => {
    const response = await context.app.inject({
        method: 'GET',
        url: `/api/c/${connection}/server/users`,
        headers,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json()
}

const dropMariadbUser = () => query(`DROP USER IF EXISTS '${user}'@'%'`)

const dropPgRole = async () => {
    const [role] = await pgQuery('SELECT 1 FROM pg_roles WHERE rolname = $1', [user])

    if (role !== undefined) {
        for (const name of ['postgres', database]) {
            await pgQuery(`DROP OWNED BY ${user}`, [], name).catch(() => undefined)
        }

        await pgQuery(`DROP ROLE ${user}`)
    }
}

beforeAll(async () => {
    await createDatabase(database)
    await createPgDatabase(database)
    await dropMariadbUser()
    await dropPgRole()
}, 120000)

afterAll(async () => {
    await context.close()
    await dropMariadbUser()
    await dropPgRole()
    await dropDatabase(database)
    await dropPgDatabase(database)
})

describe('MariaDB users', () => {
    it('creates a user with read access that can read and cannot write, then widens and removes it', async () => {
        const password = 'Secret-pass-1'
        const create = {
            action: 'create',
            name: user,
            host: '%',
            password,
            database,
            level: 'read',
        }
        const preview = (await post('it', {
            ...create,
            preview: true,
        })).json()
        const unconfirmed = await post('it', create)
        const readOnly = await post('ro', {
            ...create,
            confirmed: true,
        })
        const created = await post('it', {
            ...create,
            confirmed: true,
        })
        const connection = await createConnection({
            host,
            user,
            password,
            database,
        })

        try {
            const [rows] = await connection.query('SELECT count(*) AS total FROM customers')
            const write = await connection.query('DELETE FROM customers').then(() => null,
                (failure: Error) => failure.message)

            expect((rows as Array<{
                total: number
            }>)[0].total).toBeGreaterThan(0)
            expect(write).toMatch(/denied/)
        } finally {
            await connection.end()
        }

        const listed = (await users('it')).find((item) => item.name === user)
        const widened = await post('it', {
            action: 'grant',
            name: user,
            host: '%',
            database,
            level: 'write',
            confirmed: true,
        })
        const widenedList = (await users('it')).find((item) => item.name === user)
        const own = (await users('it')).find((item) => item.own)
        const ownChange = await post('it', {
            action: 'password',
            name: own?.name,
            host: own?.host,
            password: 'x',
            confirmed: true,
        })
        const typedMissing = await post('it', {
            action: 'drop',
            name: user,
            host: '%',
            confirmed: true,
        })
        const dropped = await post('it', {
            action: 'drop',
            name: user,
            host: '%',
            confirmText: user,
        })

        expect(preview.sql).toContain('IDENTIFIED BY PASSWORD \'••••••••\'')
        expect(preview.sql).not.toContain(password)
        expect(preview.sql).toContain('GRANT SELECT ON `strata\\_it\\_users`.* TO')
        expect(unconfirmed.statusCode).toBe(409)
        expect(readOnly.statusCode).toBe(403)
        expect(created.statusCode, created.body).toBe(200)
        expect(created.body).not.toContain(password)
        expect(listed?.databases).toEqual([{
            database,
            level: 'read',
            privileges: ['SELECT'],
        }])
        expect(listed?.grants.join('\n')).not.toMatch(/\*[0-9A-F]{40}/)
        expect(widened.statusCode, widened.body).toBe(200)
        expect(widenedList?.databases[0].level).toBe('write')
        expect(own).toBeDefined()
        expect(ownChange.statusCode).toBe(400)
        expect(typedMissing.statusCode).toBe(409)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect((await users('it')).some((item) => item.name === user)).toBe(false)
    })
})

describe('PostgreSQL roles', () => {
    it('creates a role with a hashed password and read access, then changes it and drops it', async () => {
        const password = 'Secret-pass-2'
        const created = await post('pg', {
            action: 'create',
            name: user,
            password,
            database,
            level: 'read',
            confirmed: true,
        })
        const [stored] = await pgQuery<{
            password: string
        }>('SELECT rolpassword AS password FROM pg_authid WHERE rolname = $1', [user])
        const client = new pg.Client({
            host: pgHost,
            user,
            password,
            database,
        })
        await client.connect()

        try {
            const read = await client.query('SELECT count(*) AS total FROM customers')
            const write = await client.query('DELETE FROM customers').then(() => null,
                (failure: Error) => failure.message)

            expect(Number(read.rows[0].total)).toBeGreaterThan(0)
            expect(write).toMatch(/permission denied/)
        } finally {
            await client.end()
        }

        const listed = (await users('pg')).find((item) => item.name === user)
        const widened = await post('pg', {
            action: 'grant',
            name: user,
            database,
            level: 'write',
            confirmed: true,
        })
        const widenedList = (await users('pg')).find((item) => item.name === user)
        const own = await post('pg', {
            action: 'drop',
            name: 'postgres',
            confirmText: 'postgres',
        })
        await pgQuery('CREATE TABLE owned_by_role (id int)', [], database)
        await pgQuery(`ALTER TABLE owned_by_role OWNER TO ${user}`, [], database)
        const preview = (await post('pg', {
            action: 'drop',
            name: user,
            preview: true,
        })).json()
        const dropped = await post('pg', {
            action: 'drop',
            name: user,
            confirmText: user,
        })
        const [kept] = await pgQuery<{
            owner: string
        }>('SELECT tableowner AS owner FROM pg_tables WHERE tablename = \'owned_by_role\'', [], database)

        expect(created.statusCode, created.body).toBe(200)
        expect(created.body).not.toContain(password)
        expect(stored.password).toMatch(/^SCRAM-SHA-256\$4096:/)
        expect(listed?.databases).toEqual([{
            database,
            level: 'read',
            privileges: ['CONNECT'],
        }])
        expect(widened.statusCode, widened.body).toBe(200)
        expect(widenedList?.databases[0].level).toBe('write')
        expect(own.statusCode).toBe(400)
        expect(preview.sql).toContain(`-- in database ${database}\nREASSIGN OWNED BY "${user}" TO CURRENT_USER;`)
        expect(dropped.statusCode, dropped.body).toBe(200)
        expect(kept.owner).toBe('postgres')
        expect((await users('pg')).some((item) => item.name === user)).toBe(false)
    })

    it('has no users on SQLite', async () => {
        const response = await context.app.inject({
            method: 'GET',
            url: '/api/c/lite/server/users',
            headers,
        })

        expect(response.statusCode).toBe(400)
    })
})
