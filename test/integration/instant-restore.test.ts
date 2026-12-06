import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    readMeta,
    readyDatabaseFor,
    storageDatabaseFor,
    withSnapshotConnection,
    writeMeta,
} from '../../src/drivers/mariadb/snapshots.js'
import { defined } from '../defined.js'
import { createDatabase, dropDatabase, fingerprint, headers, query, testApp } from './helpers.js'

const database = 'strata_it_instant'
const context = testApp({
    instantRestoreMiB: 1024,
})
const base = `/api/c/it/db/${database}`

type State = {
    id: string
    name: string
    kind: string
    sizeBytes: number
    storageDatabase: string
    instant: boolean
}

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

const states = async (): Promise<State[]> => (await context.app.inject({
    method: 'GET',
    url: `${base}/snapshots`,
    headers,
})).json().snapshots

const save = async (name: string): Promise<State> => {
    const response = await post(`${base}/snapshots`, {
        name,
    })
    const operation = await context.snapshots.wait(response.json().operationId)
    expect(operation.state).toBe('done')
    await context.snapshots.preparations()

    return defined((await states()).find((item) => item.name === name))
}

const restore = async (id: string) => {
    const response = await post(`${base}/snapshots/${id}/restore`, {
        confirmText: database,
    })

    return context.snapshots.wait(response.json().operationId)
}

const schemas = async (): Promise<string[]> => (await query<{
    name: string
}>(
    'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE \'\\_\\_strata\\_%\'',
)).map((row) => row.name)

beforeAll(async () => {
    for (const name of await schemas()) {
        await dropDatabase(name)
    }

    await createDatabase(database)
})

afterAll(async () => {
    await context.snapshots.preparations()
    await context.close()
    await dropDatabase(database)

    for (const name of await schemas()) {
        await dropDatabase(name)
    }
})

describe('instant restore', () => {
    let original: Record<string, unknown>
    let saved: State

    it('keeps a ready copy of a saved state and counts it in the state size', async () => {
        original = await fingerprint(database)
        saved = await save('before import')
        const [storage] = await query<{
            size: string
        }>(`
            SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS size FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?
        `, [storageDatabaseFor(saved.id)])

        expect(saved.instant).toBe(true)
        expect(await schemas()).toContain(readyDatabaseFor(saved.id))
        expect(saved.sizeBytes).toBeGreaterThan(Number(storage.size))
        expect((await fingerprint(readyDatabaseFor(saved.id))).tables)
            .toEqual((await fingerprint(storageDatabaseFor(saved.id))).tables)
    })

    it('restores from the ready copy and prepares a new one in the background', async () => {
        await query(`UPDATE ${database}.orders SET status = 'shipped' WHERE id <= 100`)
        await query(`DELETE FROM ${database}.order_items WHERE order_id > 19000`)
        await query(`ALTER TABLE ${database}.customers ADD COLUMN loyalty INT NULL`)
        await query(`DROP VIEW ${database}.paid_orders`)

        const operation = await restore(saved.id)

        expect(operation.state).toBe('done')
        expect(await fingerprint(database)).toEqual(original)

        await context.snapshots.preparations()
        const again = defined((await states()).find((item) => item.id === saved.id))

        expect(again.instant).toBe(true)
        expect((await fingerprint(readyDatabaseFor(saved.id))).tables)
            .toEqual((await fingerprint(storageDatabaseFor(saved.id))).tables)
    })

    it('keeps no ready copy of automatic states', async () => {
        const automatic = (await states()).filter((item) => item.kind === 'auto')

        expect(automatic.length).toBeGreaterThan(0)
        expect(automatic.every((item) => ! item.instant)).toBe(true)
        expect(await schemas()).not.toContain(readyDatabaseFor(defined(automatic[0]).id))
    })

    it('copies the state when the ready copy is missing', async () => {
        await dropDatabase(readyDatabaseFor(saved.id))
        await query(`UPDATE ${database}.customers SET name = 'Changed' WHERE id <= 10`)

        expect((await states()).find((item) => item.id === saved.id)?.instant).toBe(false)

        const operation = await restore(saved.id)

        expect(operation.state).toBe('done')
        expect(await fingerprint(database)).toEqual(original)
        await context.snapshots.preparations()
    })

    it('copies the state when the ready copy lacks a table', async () => {
        await context.snapshots.preparations()
        await query(`DROP TABLE ${readyDatabaseFor(saved.id)}.settings`)
        await query(`DELETE FROM ${database}.settings`)

        const operation = await restore(saved.id)

        expect(operation.state).toBe('done')
        expect(await fingerprint(database)).toEqual(original)
        await context.snapshots.preparations()
    })

    it('rolls back to the exact previous state when an instant restore fails', async () => {
        const broken = await save('broken on purpose')
        expect(broken.instant).toBe(true)
        await withSnapshotConnection(defined(context.clients.get('it')), async (connection) => {
            const meta = defined(await readMeta(connection, broken.storageDatabase))
            meta.definitions.push({
                kind: 'view',
                name: 'cannot_exist',
                sql: 'CREATE VIEW cannot_exist AS SELECT missing_column FROM missing_table',
                sqlMode: null,
            })
            await writeMeta(connection, broken.storageDatabase, meta)
        })
        await query(`UPDATE ${database}.customers SET name = 'Current state' WHERE id = 3`)
        const current = await fingerprint(database)

        const operation = await restore(broken.id)

        expect(operation.state).toBe('rolled-back')
        expect(operation.error).toContain('cannot_exist')
        expect(await fingerprint(database)).toEqual(current)
    })

    it('deletes the ready copy together with the state', async () => {
        await context.snapshots.preparations()
        const response = await post(`${base}/snapshots/${saved.id}/delete`, {
            confirmed: true,
        })

        expect(response.statusCode).toBe(200)
        expect(await schemas()).not.toContain(readyDatabaseFor(saved.id))
        expect(await schemas()).not.toContain(storageDatabaseFor(saved.id))
    })

    it('hides ready copies from the database list and keeps them read-only', async () => {
        const other = await save('read-only check')
        const ready = readyDatabaseFor(other.id)
        const databases = (await context.app.inject({
            method: 'GET',
            url: '/api/c/it/databases',
            headers,
        })).json()
        const write = await post(`/api/c/it/db/${ready}/query`, {
            sql: 'DELETE FROM orders',
            confirmText: ready,
        })

        expect(databases.some((item: {
            name: string
        }) => item.name === ready)).toBe(false)
        expect(write.statusCode).toBe(403)
    })
})
