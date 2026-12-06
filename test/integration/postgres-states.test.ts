import { gunzipSync } from 'node:zlib'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defined } from '../defined.js'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgDatabases, pgHost, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_states'
const copy = 'strata_it_pg_states_copy'
const renamed = 'strata_it_pg_states_moved'
const context = testApp()
const base = `/api/c/pg/db/${database}`

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const get = (url: string) => context.app.inject({
    method: 'GET',
    url,
    headers,
})

type Overview = {
    snapshots: Array<{
        id: string
        name: string
        kind: string
        complete: boolean
        sizeBytes: number
        storageDatabase: string
        sourceDatabase: string
        tables: Array<{
            name: string
        }>
    }>
    databaseSizeBytes: number
}

const overview = async (name = database): Promise<Overview> => (await get(`/api/c/pg/db/${name}/snapshots`)).json()

const finish = (operationId: string) => context.snapshots.wait(operationId)

const save = async (name: string) => {
    const response = await post(`${base}/snapshots`, {
        name,
    })
    const operation = await finish(response.json().operationId)

    expect(operation.error).toBeNull()
    expect(operation.state).toBe('done')

    return defined((await overview()).snapshots.find((item) => item.name === name))
}

const count = async (table: string, target = database): Promise<number> => Number((await pgQuery<{
    total: string
}>(`SELECT count(*) AS total FROM ${table}`, [], target))[0].total)

const connectOther = async (target: string): Promise<pg.Client> => {
    const other = new pg.Client({
        host: pgHost,
        user: 'postgres',
        password: '',
        database: target,
        application_name: 'shop-api',
    })
    await other.connect()

    return other
}

const cleanUp = async () => {
    for (const name of [database, copy, renamed, ...await pgDatabases('__strata_')]) {
        await dropPgDatabase(name)
    }
}

beforeAll(async () => {
    await cleanUp()
    await createPgDatabase(database)
    await pgQuery(`COMMENT ON DATABASE ${database} IS 'Shop for tests'`)
    await pgQuery(`ALTER DATABASE ${database} SET work_mem TO '8MB'`)
}, 120000)

afterAll(async () => {
    await context.close()
    await cleanUp()
})

describe('PostgreSQL saved states', () => {
    it('saves a state as a template copy with its tables', async () => {
        const state = await save('Clean shop')

        expect(state.kind).toBe('manual')
        expect(state.complete).toBe(true)
        expect(state.storageDatabase).toMatch(/^__strata_[0-9a-f]{12}$/)
        expect(state.sizeBytes).toBeGreaterThan(0)
        expect(state.tables.map((table) => table.name)).toEqual(expect.arrayContaining(['orders', 'audit.events']))
        expect(await count('orders', state.storageDatabase)).toBe(20000)

        const databases = (await get('/api/c/pg/databases')).json() as Array<{
            name: string
        }>

        expect(databases.map((item) => item.name)).not.toContain(state.storageDatabase)
    })

    it('compares a saved state with the current data', async () => {
        const state = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        await pgQuery('DELETE FROM order_items WHERE order_id <= 10', [], database)
        await pgQuery('ALTER TABLE products ADD COLUMN weight numeric', [], database)
        await pgQuery('CREATE TABLE extra (id int PRIMARY KEY)', [], database)
        const comparison = (await get(`${base}/snapshots/${state.id}/compare`)).json() as Array<{
            table: string
            savedRows: number | null
            currentRows: number | null
            schemaChanged: boolean
        }>

        expect(comparison.find((item) => item.table === 'order_items')).toEqual({
            table: 'order_items',
            savedRows: 40000,
            currentRows: 39980,
            schemaChanged: false,
        })
        expect(comparison.find((item) => item.table === 'products')?.schemaChanged).toBe(true)
        expect(comparison.find((item) => item.table === 'extra')).toMatchObject({
            savedRows: null,
            currentRows: 0,
        })
    })

    it('compares the rows of a table with a saved state', async () => {
        const state = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        await pgQuery('UPDATE customers SET name = \'Changed Customer\' WHERE id = 3', [], database)
        await pgQuery('INSERT INTO customers (email, name, created_at) VALUES (\'new@example.test\', \'New\', now())',
            [], database)
        const items = (await get(`${base}/snapshots/${state.id}/compare/order_items`)).json() as {
            counts: Record<string, number>
            removed: Array<Record<string, unknown>>
        }
        const customers = (await get(`${base}/snapshots/${state.id}/compare/customers`)).json() as {
            counts: Record<string, number>
            changed: Array<{
                key: Record<string, unknown>
                columns: string[]
                saved: Record<string, unknown>
                current: Record<string, unknown>
            }>
            added: Array<Record<string, unknown>>
        }
        const products = await get(`${base}/snapshots/${state.id}/compare/products`)
        const extra = await get(`${base}/snapshots/${state.id}/compare/extra`)

        expect(items.counts).toEqual({
            added: 0,
            removed: 20,
            changed: 0,
        })
        expect(items.removed[0]).toMatchObject({
            order_id: 1,
            line: 1,
        })
        expect(customers.counts).toEqual({
            added: 1,
            removed: 0,
            changed: 1,
        })
        expect(customers.changed[0]).toMatchObject({
            key: {
                id: 3,
            },
            columns: ['name'],
            current: {
                name: 'Changed Customer',
            },
        })
        expect(customers.added[0].email).toBe('new@example.test')
        expect(products.statusCode, products.body).toBe(200)
        expect(products.json().counts.changed).toBe(0)
        expect(extra.statusCode).toBe(400)
    })

    it('compares two saved states table by table and row by row', async () => {
        const clean = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        const changed = await save('Changed shop')
        const query = `?against=${changed.id}`
        const tables = (await get(`${base}/snapshots/${clean.id}/compare${query}`)).json() as Array<{
            table: string
            savedRows: number | null
            currentRows: number | null
            schemaChanged: boolean
        }>
        const items = (await get(`${base}/snapshots/${clean.id}/compare/order_items${query}&limit=0`)).json()
        const customers = (await get(`${base}/snapshots/${clean.id}/compare/customers${query}`)).json()
        const unknown = await get(`${base}/snapshots/${clean.id}/compare?against=000000000000`)

        expect(tables.find((item) => item.table === 'order_items')).toEqual({
            table: 'order_items',
            savedRows: 40000,
            currentRows: 39980,
            schemaChanged: false,
        })
        expect(tables.find((item) => item.table === 'extra')).toMatchObject({
            savedRows: null,
            currentRows: 0,
        })
        expect(items.counts).toEqual({
            added: 0,
            removed: 20,
            changed: 0,
        })
        expect(items.removed).toEqual([])
        expect(customers.counts).toEqual({
            added: 1,
            removed: 0,
            changed: 1,
        })
        expect(unknown.statusCode).toBe(404)

        const removed = await post(`${base}/snapshots/${changed.id}/delete`, {
            confirmed: true,
        })

        expect(removed.statusCode, removed.body).toBe(200)
    })

    it('restores a state and keeps the current data as an automatic state', async () => {
        const state = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        const response = await post(`${base}/snapshots/${state.id}/restore`, {
            confirmText: database,
        })
        const operation = await finish(response.json().operationId)
        const states = (await overview()).snapshots
        const auto = defined(states.find((item) => item.kind === 'auto'))
        const [properties] = await pgQuery<{
            comment: string | null
            settings: string[] | null
        }>(`
            SELECT shobj_description(d.oid, 'pg_database') AS comment,
                (SELECT setconfig FROM pg_db_role_setting WHERE setdatabase = d.oid AND setrole = 0) AS settings
            FROM pg_database d WHERE datname = $1
        `, [database])

        expect(operation.error).toBeNull()
        expect(operation.state).toBe('done')
        expect(await count('order_items')).toBe(40000)
        expect(await count('information_schema.tables WHERE table_name = \'extra\'')).toBe(0)
        expect(auto.name).toBe('Before restoring "Clean shop"')
        expect(auto.tables.map((table) => table.name)).toContain('extra')
        expect(await count('order_items', auto.storageDatabase)).toBe(39980)
        expect(properties).toEqual({
            comment: 'Shop for tests',
            settings: ['work_mem=8MB'],
        })
        expect(states.find((item) => item.id === state.id)?.complete).toBe(true)
    })

    it('refuses to save or restore while another application is connected and names it', async () => {
        const state = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        const other = await connectOther(database)

        try {
            const sessions = (await get(`${base}/sessions`)).json() as Array<{
                command: string
            }>
            const saving = await finish((await post(`${base}/snapshots`, {
                name: 'Blocked',
            })).json().operationId)
            const restoring = await finish((await post(`${base}/snapshots/${state.id}/restore`, {
                confirmText: database,
            })).json().operationId)

            expect(sessions.map((session) => session.command)).toEqual(['shop-api'])

            for (const operation of [saving, restoring]) {
                expect(operation.state).toBe('rolled-back')
                expect(operation.error).toContain('shop-api')
                expect(operation.error).toContain('without other connections')
            }
        } finally {
            await other.end()
        }

        expect((await overview()).snapshots.map((item) => item.name)).not.toContain('Blocked')
        expect(await pgDatabases(database)).toContain(database)
        expect(await count('order_items')).toBe(40000)
    })

    it('exports a saved state as a dump', async () => {
        const state = defined((await overview()).snapshots.find((item) => item.name === 'Clean shop'))
        const response = await context.app.inject({
            method: 'GET',
            url: `${base}/snapshots/${state.id}/export`,
            headers,
        })

        expect(response.statusCode).toBe(200)
        expect(gunzipSync(response.rawPayload).toString()).toContain('CREATE TABLE public.order_items')
    })

    it('duplicates and renames a database and moves its saved states along', async () => {
        const duplicated = await finish((await post(`${base}/duplicate`, {
            target: copy,
        })).json().operationId)
        const existing = await finish((await post(`${base}/duplicate`, {
            target: copy,
        })).json().operationId)

        expect(duplicated.error).toBeNull()
        expect(await count('orders', copy)).toBe(20000)
        expect(existing.state).toBe('rolled-back')
        expect(existing.error).toContain('already exists')
        expect(await count('orders', copy)).toBe(20000)

        const unconfirmed = await post(`${base}/rename`, {
            target: renamed,
        })
        const moved = await post(`${base}/rename`, {
            target: renamed,
            confirmText: database,
        })

        expect(unconfirmed.statusCode).toBe(409)
        expect(moved.statusCode, moved.body).toBe(200)
        expect(await pgDatabases(database)).not.toContain(database)
        expect((await overview(renamed)).snapshots.map((item) => item.sourceDatabase)).toEqual([renamed, renamed])
    })

    it('deletes a saved state', async () => {
        const [first] = (await overview(renamed)).snapshots
        const unconfirmed = await post(`/api/c/pg/db/${renamed}/snapshots/${first.id}/delete`)
        const deleted = await post(`/api/c/pg/db/${renamed}/snapshots/${first.id}/delete`, {
            confirmed: true,
        })

        expect(unconfirmed.statusCode).toBe(409)
        expect(deleted.statusCode).toBe(200)
        expect(await pgDatabases(first.storageDatabase)).toEqual([])
        expect((await overview(renamed)).snapshots).toHaveLength(1)
    })

    it('switches the data with the git branch', async () => {
        const switchTo = async (branch: string): Promise<string> => {
            const response = await post(`/api/c/pg/db/${renamed}/branch`, {
                branch,
                confirmText: renamed,
            })
            expect(response.statusCode, response.body).toBe(200)
            const result = response.json()

            if (result.operationId !== null) {
                expect((await finish(result.operationId)).error).toBeNull()
            }

            return result.action
        }

        const items = await count('order_items', renamed)

        expect(await switchTo('master')).toBe('recorded')
        expect(await switchTo('feature')).toBe('saved')

        await pgQuery('DELETE FROM order_items WHERE order_id > 19000', [], renamed)
        const changed = await count('order_items', renamed)

        expect(await switchTo('master')).toBe('restored')
        expect(await count('order_items', renamed)).toBe(items)
        expect(await switchTo('feature')).toBe('restored')
        expect(await count('order_items', renamed)).toBe(changed)
        expect(changed).toBeLessThan(items)
        expect((await overview(renamed)).snapshots.filter((item) => item.kind === 'branch').map((item) => item.name))
            .toEqual(['master'])
    })
})
