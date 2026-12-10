import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { storageDatabaseFor, writeMeta, withSnapshotConnection, readMeta } from '../../src/drivers/mariadb/snapshots.js'
import { defined } from '../defined.js'
import { createDatabase, dropDatabase, fingerprint, headers, query, testApp } from './helpers.js'

const database = 'strata_it_states'
const context = testApp()
const base = `/api/c/it/db/${database}`

const post = (url: string, payload: unknown = {}) => context.app.inject({
    method: 'POST',
    url,
    headers,
    payload: payload as Record<string, unknown>,
})

type Overview = {
    snapshots: Array<{
        id: string
        name: string
        kind: string
        complete: boolean
        sizeBytes: number
        storageDatabase: string
        suggestCleanup: boolean
    }>
    totalSizeBytes: number
    operations: Array<{
        id: string
        state: string
    }>
}

const overview = async (): Promise<Overview> => (await context.app.inject({
    method: 'GET',
    url: `${base}/snapshots`,
    headers,
})).json()

const finish = async (operationId: string) => {
    const result = await context.snapshots.wait(operationId)

    return result
}

const save = async (name: string) => {
    const response = await post(`${base}/snapshots`, {
        name,
    })
    expect(response.statusCode).toBe(200)
    const operation = await finish(response.json().operationId)
    expect(operation.error).toBeNull()
    expect(operation.state).toBe('done')

    return defined((await overview()).snapshots.find((item) => item.name === name))
}

const restore = async (id: string) => {
    const response = await post(`${base}/snapshots/${id}/restore`, {
        confirmText: database,
    })
    expect(response.statusCode).toBe(200)

    return finish(response.json().operationId)
}

const snapshotDatabases = async (): Promise<string[]> => (await query<{
    name: string
}>(
    'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE \'\\_\\_strata\\_%\'',
)).map((row) => row.name)

beforeAll(async () => {
    for (const name of await snapshotDatabases()) {
        await dropDatabase(name)
    }

    await createDatabase(database)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(database)

    for (const name of await snapshotDatabases()) {
        await dropDatabase(name)
    }
})

describe('saved states', () => {
    let original: Record<string, unknown>
    let before: {
        id: string
    }
    let modified: Record<string, unknown>

    it('saves a complete copy of tables, views, triggers and routines', async () => {
        original = await fingerprint(database)
        before = await save('before migration 42')
        const stored = await fingerprint(storageDatabaseFor(before.id))
        const list = await overview()

        expect(list.snapshots[0]).toMatchObject({
            name: 'before migration 42',
            kind: 'manual',
            complete: true,
        })
        expect(list.totalSizeBytes).toBeGreaterThan(0)

        for (const key of Object.keys(original).filter((item) => item.startsWith('table:'))) {
            expect((stored[key] as {
                checksum: string
            }).checksum).toBe((original[key] as {
                checksum: string
            }).checksum)
        }
    })

    it('restores data, schema, auto increments, views, triggers and routines', async () => {
        await query(`UPDATE ${database}.orders SET status = 'shipped' WHERE id <= 100`)
        await query(`DELETE FROM ${database}.order_items WHERE order_id > 19000`)
        await query(`INSERT INTO ${database}.products (sku, title, price) VALUES ('SKU-X', 'Added later', 1)`)
        await query(`ALTER TABLE ${database}.customers ADD COLUMN loyalty INT NULL, DROP COLUMN notes`)
        await query(`CREATE TABLE ${database}.migration_only (id INT PRIMARY KEY)`)
        await query(`DROP TABLE ${database}.settings`)
        await query(`DROP VIEW ${database}.paid_orders`)
        await query(`DROP TRIGGER ${database}.orders_audit`)
        await query(`DROP PROCEDURE ${database}.order_count`)
        modified = await fingerprint(database)
        expect(modified).not.toEqual(original)

        const operation = await restore(before.id)

        expect(operation.error).toBeNull()
        expect(operation.state).toBe('done')
        expect(await fingerprint(database)).toEqual(original)
    })

    it('keeps the replaced state as an automatic save, so the restore can be undone', async () => {
        const list = await overview()
        const auto = defined(list.snapshots.find((item) => item.kind === 'auto'))

        expect(auto.name).toBe('Before restoring "before migration 42"')
        expect(list.snapshots.find((item) => item.id === before.id)).toBeDefined()

        const operation = await restore(auto.id)

        expect(operation.state).toBe('done')
        expect(await fingerprint(database)).toEqual(modified)
    })

    it('switches between states repeatedly like branches', async () => {
        const after = await save('after migration 42')
        await restore(before.id)
        expect(await fingerprint(database)).toEqual(original)
        await restore(after.id)
        expect(await fingerprint(database)).toEqual(modified)
        await restore(before.id)
        expect(await fingerprint(database)).toEqual(original)
    })

    it('keeps triggers working after a restore', async () => {
        await query(`UPDATE ${database}.orders SET status = 'cancelled' WHERE id = 2`)
        const [row] = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM ${database}.audit_log`)

        expect(Number(row.total)).toBe(1)
        await restore(before.id)
    })

    it('requires the database name to restore and refuses unknown or foreign states', async () => {
        const missingConfirmation = await post(`${base}/snapshots/${before.id}/restore`, {})
        const wrongConfirmation = await post(`${base}/snapshots/${before.id}/restore`, {
            confirmText: 'shop',
        })
        const unknown = await post(`${base}/snapshots/000000000000/restore`, {
            confirmText: database,
        })
        const readOnly = await post(`/api/c/ro/db/${database}/snapshots/${before.id}/restore`, {
            confirmText: database,
        })

        expect(missingConfirmation.statusCode).toBe(409)
        expect(wrongConfirmation.statusCode).toBe(409)
        expect(unknown.statusCode).toBe(404)
        expect(readOnly.statusCode).toBe(403)
    })

    it('rolls back to the exact previous state when a restore fails midway', async () => {
        const broken = await save('broken on purpose')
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
        const databasesBefore = await snapshotDatabases()

        const operation = await restore(broken.id)

        expect(operation.state).toBe('rolled-back')
        expect(operation.error).toContain('cannot_exist')
        expect(await fingerprint(database)).toEqual(current)
        expect(await snapshotDatabases()).toEqual(databasesBefore)
    })

    it('rolls back when copying one table fails while other tables are copied in parallel', async () => {
        const broken = await save('broken table')
        await query(`ALTER TABLE ${broken.storageDatabase}.orders DROP COLUMN reference`)
        await query(`UPDATE ${database}.customers SET name = 'Parallel state' WHERE id = 4`)
        const current = await fingerprint(database)
        const databasesBefore = await snapshotDatabases()

        const operation = await restore(broken.id)

        expect(operation.state).toBe('rolled-back')
        expect(operation.error).toContain('reference')
        expect(await fingerprint(database)).toEqual(current)
        expect(await snapshotDatabases()).toEqual(databasesBefore)
    })

    it('recovers an interrupted restore after a crash', async () => {
        const current = await fingerprint(database)
        const operation = await restore(before.id)
        const restored = await fingerprint(database)
        expect(operation.state).toBe('done')
        expect(restored).toEqual(original)

        const crashed = defined(context.store.getOperation(operation.id))
        context.store.updateOperation(operation.id, {
            state: 'interrupted',
            step: 'copying',
        })
        const recovered = await post(`/api/c/it/operations/${crashed.id}/recover`)

        expect(recovered.json().state).toBe('rolled-back')
        expect(await fingerprint(database)).toEqual(current)
    })

    it('suggests cleaning old automatic saves and deletes only after confirmation', async () => {
        const list = await overview()
        const automatic = list.snapshots.filter((item) => item.kind === 'auto')

        expect(automatic.length).toBeGreaterThan(5)
        expect(automatic.slice(5).every((item) => item.suggestCleanup)).toBe(true)
        expect(automatic.slice(0, 5).every((item) => ! item.suggestCleanup)).toBe(true)

        const target = defined(automatic.at(-1))
        const unconfirmed = await post(`${base}/snapshots/${target.id}/delete`, {})
        const confirmed = await post(`${base}/snapshots/${target.id}/delete`, {
            confirmed: true,
        })

        expect(unconfirmed.statusCode).toBe(409)
        expect(confirmed.statusCode).toBe(200)
        expect(await snapshotDatabases()).not.toContain(target.storageDatabase)
        expect((await fingerprint(database)).views).toEqual(['paid_orders'])
    })

    it('compares a state with the current database', async () => {
        await query(`DELETE FROM ${database}.order_items WHERE order_id = 1`)
        const comparison = (await context.app.inject({
            method: 'GET',
            url: `${base}/snapshots/${before.id}/compare`,
            headers,
        })).json()
        const items = comparison.find((item: {
            table: string
        }) => item.table === 'order_items')

        expect(items.savedRows - items.currentRows).toBe(2)
        expect(items.schemaChanged).toBe(false)
    })

    it('hides state databases from the database list and keeps them read-only', async () => {
        const databases = (await context.app.inject({
            method: 'GET',
            url: '/api/c/it/databases',
            headers,
        })).json()
        const write = await post(`/api/c/it/db/${storageDatabaseFor(before.id)}/query`, {
            sql: 'DELETE FROM orders',
            confirmText: storageDatabaseFor(before.id),
        })

        expect(databases.some((item: {
            name: string
        }) => item.name.startsWith('__strata_'))).toBe(false)
        expect(write.statusCode).toBe(403)
    })

    it('compares two saved states table by table and row by row', async () => {
        const after = defined((await overview()).snapshots.find((item) => item.name === 'after migration 42'))
        const inject = (url: string) => context.app.inject({
            method: 'GET',
            url,
            headers,
        })
        const against = `?against=${after.id}`
        const tables = (await inject(`${base}/snapshots/${before.id}/compare${against}`)).json() as Array<{
            table: string
            savedRows: number | null
            currentRows: number | null
            schemaChanged: boolean
        }>
        const orders = (await inject(`${base}/snapshots/${before.id}/compare/orders${against}&limit=0`)).json()
        const items = (await inject(`${base}/snapshots/${before.id}/compare/order_items${against}`)).json()
        const unknown = await inject(`${base}/snapshots/${before.id}/compare?against=000000000000`)
        const [expected] = await query<{
            changed: number
            removed: number
        }>(`
            SELECT
                (SELECT COUNT(*) FROM ${storageDatabaseFor(before.id)}.orders b JOIN ${after.storageDatabase}.orders a
                    USING (id) WHERE NOT (b.status <=> a.status)) AS changed,
                (SELECT COUNT(*) FROM ${storageDatabaseFor(before.id)}.order_items WHERE order_id > 19000) AS removed
        `)

        expect(tables.find((item) => item.table === 'migration_only')).toMatchObject({
            savedRows: null,
            currentRows: 0,
        })
        expect(tables.find((item) => item.table === 'settings')).toMatchObject({
            currentRows: null,
        })
        expect(tables.find((item) => item.table === 'customers')?.schemaChanged).toBe(true)
        expect(orders.counts).toEqual({
            added: 0,
            removed: 0,
            changed: Number(expected.changed),
        })
        expect(orders.changed).toEqual([])
        expect(Number(expected.changed)).toBeGreaterThan(0)
        expect(items.counts.removed).toBe(Number(expected.removed))
        expect(items.removed.length).toBe(Math.min(100, Number(expected.removed)))
        expect(unknown.statusCode).toBe(404)
    })
})

describe('trying a migration', () => {
    const tryMigration = async () => {
        const response = await post(`${base}/migration-trial`)
        expect(response.statusCode, response.body).toBe(200)
        const operation = await finish(response.json().operationId)
        expect(operation.state).toBe('done')

        return defined((await overview()).snapshots.find((item) => item.id === operation.snapshotId))
    }

    const run = (sql: string) => post(`${base}/query`, {
        sql,
        confirmText: database,
    })

    it('saves a state first and undoes the migration with a click, while it is the newest state', async () => {
        const original = await fingerprint(database)
        const trial = await tryMigration()
        const response = await run(`ALTER TABLE customers ADD COLUMN source VARCHAR(20) NULL;
            UPDATE customers SET source = 'web';
            ALTER TABLE customers ADD COLUMN source VARCHAR(20) NULL;
            UPDATE customers SET source = 'never'`)
        expect(response.statusCode, response.body).toBe(200)
        const results = response.json()

        expect(trial.name).toMatch(/^Before trying a migration, \d{4}-\d\d-\d\d \d\d:\d\d UTC$/)
        expect(results).toHaveLength(3)
        expect(results[1].affectedRows).toBeGreaterThan(0)
        expect(results[2].error).toContain('Duplicate column')

        const restored = await post(`${base}/snapshots/${trial.id}/restore`, {
            confirmed: true,
        })
        expect(restored.statusCode, restored.body).toBe(200)
        expect((await finish(restored.json().operationId)).state).toBe('done')
        expect(await fingerprint(database)).toEqual(original)
    })

    it('still asks for the database name to restore any other state', async () => {
        const trial = await tryMigration()
        const manual = await save('manual after trial')
        const older = await post(`${base}/snapshots/${trial.id}/restore`, {
            confirmed: true,
        })
        const other = await post(`${base}/snapshots/${manual.id}/restore`, {
            confirmed: true,
        })

        expect(older.statusCode).toBe(409)
        expect(older.json()).toMatchObject({
            confirmation: 'typed',
            expected: database,
        })
        expect(other.statusCode).toBe(409)
        expect((await post(`${base}/snapshots/missing/restore`, {
            confirmed: true,
        })).statusCode).toBe(404)
    })
})
