import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CliError, run, type Api } from '../../src/cli.js'
import { readMeta, withSnapshotConnection, writeMeta } from '../../src/drivers/mariadb/snapshots.js'
import { defined } from '../defined.js'
import { createDatabase, dropDatabase, fingerprint, headers, query, testApp, testConfig } from './helpers.js'

const database = 'strata_it_branches'
const fresh = 'strata_it_branches_fresh'
const local = defined(testConfig().connections.find((item) => item.id === 'it'))
const context = testApp({
    instantRestoreMiB: 1024,
    connections: [...testConfig().connections, {
        ...local,
        id: 'stage',
        label: 'Staging copy',
        environment: 'staging',
    }],
})
const base = `/api/c/it/db/${database}`

type State = {
    id: string
    name: string
    kind: string
    instant: boolean
    storageDatabase: string
}

type Overview = {
    snapshots: State[]
    branch: string | null
}

type Switch = {
    branch: string
    previous: string | null
    action: string
    operationId: string | null
}

const overview = async (): Promise<Overview> => (await context.app.inject({
    method: 'GET',
    url: `${base}/snapshots`,
    headers,
})).json()

const request = (branch: string, confirmText = database, connection = 'it') =>
    context.app.inject({
        method: 'POST',
        url: `/api/c/${connection}/db/${database}/branch`,
        headers,
        payload: {
            branch,
            confirmText,
        },
    })

const switchTo = async (branch: string): Promise<Switch & {
    state: string | null
    error: string | null
}> => {
    const response = await request(branch)
    expect(response.statusCode).toBe(200)
    const result = response.json() as Switch
    const operation = result.operationId === null ? null : await context.snapshots.wait(result.operationId)
    await context.snapshots.preparations()

    return {
        ...result,
        state: operation?.state ?? null,
        error: operation?.error ?? null,
    }
}

const branchStates = async (): Promise<State[]> => (await overview()).snapshots
    .filter((item) => item.kind === 'branch')

const api: Api = async (method, url, body) => {
    const response = await context.app.inject({
        method,
        url,
        headers: body === undefined ? {} : headers,
        payload: body as Record<string, unknown> | undefined,
    })

    if (response.statusCode >= 400) {
        throw new CliError(response.json().error)
    }

    return response.json()
}

const cli = async (...argv: string[]): Promise<string[]> => {
    const lines: string[] = []
    await run(argv, api, (line) => {
        lines.push(line)
    })

    return lines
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
    await createDatabase(fresh)
})

afterAll(async () => {
    await context.snapshots.preparations()
    await context.close()
    await dropDatabase(database)
    await dropDatabase(fresh)

    for (const name of await schemas()) {
        await dropDatabase(name)
    }
})

describe('branch states', () => {
    let master: Record<string, unknown>
    let feature: Record<string, unknown>

    it('remembers the first branch without touching the data', async () => {
        master = await fingerprint(database)
        const result = await switchTo('master')

        expect(result).toMatchObject({
            branch: 'master',
            previous: null,
            action: 'recorded',
            operationId: null,
        })
        expect((await overview()).branch).toBe('master')
        expect(await branchStates()).toEqual([])
        expect(await fingerprint(database)).toEqual(master)
    })

    it('saves the data of the branch it leaves and keeps the data for a new branch', async () => {
        const result = await switchTo('feature/orders')

        expect(result).toMatchObject({
            previous: 'master',
            action: 'saved',
            state: 'done',
        })
        expect(await fingerprint(database)).toEqual(master)
        expect((await overview()).branch).toBe('feature/orders')
        expect((await branchStates()).map((item) => [item.name, item.instant])).toEqual([['master', true]])
    })

    it('switches back to the data of the other branch and keeps the data it leaves', async () => {
        await query(`UPDATE ${database}.orders SET status = 'shipped' WHERE id <= 100`)
        await query(`ALTER TABLE ${database}.customers ADD COLUMN loyalty INT NULL`)
        feature = await fingerprint(database)

        const result = await switchTo('master')

        expect(result).toMatchObject({
            previous: 'feature/orders',
            action: 'restored',
            state: 'done',
        })
        expect(await fingerprint(database)).toEqual(master)
        expect((await branchStates()).map((item) => [item.name, item.instant])).toEqual([['feature/orders', true]])
        expect((await overview()).snapshots.some((item) => item.kind === 'auto')).toBe(false)
    })

    it('switches again and keeps one state per branch', async () => {
        const result = await switchTo('feature/orders')

        expect(result).toMatchObject({
            action: 'restored',
            state: 'done',
        })
        expect(await fingerprint(database)).toEqual(feature)
        expect((await branchStates()).map((item) => item.name)).toEqual(['master'])
        expect((await switchTo('feature/orders')).action).toBe('unchanged')
    })

    it('needs the typed confirmation before it replaces the data', async () => {
        const response = await request('master', '')

        expect(response.statusCode).toBe(409)
        expect((await overview()).branch).toBe('feature/orders')
        expect(await fingerprint(database)).toEqual(feature)
    })

    it('keeps the branch and the data when the switch fails', async () => {
        const target = defined((await branchStates()).find((item) => item.name === 'master'))
        await withSnapshotConnection(defined(context.clients.get('it')), async (connection) => {
            const meta = defined(await readMeta(connection, target.storageDatabase))
            meta.definitions.push({
                kind: 'view',
                name: 'cannot_exist',
                sql: 'CREATE VIEW cannot_exist AS SELECT missing_column FROM missing_table',
                sqlMode: null,
            })
            await writeMeta(connection, target.storageDatabase, meta)
        })

        const result = await switchTo('master')

        expect(result.state).toBe('rolled-back')
        expect(result.error).toContain('cannot_exist')
        expect(await fingerprint(database)).toEqual(feature)
        expect((await overview()).branch).toBe('feature/orders')
        expect((await branchStates()).map((item) => item.name)).toEqual(['master'])
    })

    it('refuses branch states on connections that are not local', async () => {
        const response = await request('master', database, 'stage')

        expect(response.statusCode).toBe(403)
        expect(response.json().error).toContain('only work on local connections')
    })

    it('switches from the command line and skips a detached HEAD', async () => {
        expect(await cli('switch', database, '')).toEqual(['No branch is checked out; nothing to switch'])
        await expect(cli('switch', database)).rejects.toThrow('Missing the branch')

        const lines = await cli('switch', database, 'feature/search', '--confirm', database)
        await context.snapshots.preparations()

        expect(lines.at(-1)).toBe(`${database} keeps its current data on branch feature/search; the data of branch `
            + 'feature/orders is saved')
        expect((await branchStates()).map((item) => item.name).sort()).toEqual(['feature/orders', 'master'])
        expect((await cli('switch', database, 'feature/search', '--confirm', database)).at(-1))
            .toBe(`${database} is already on branch feature/search`)
    })

    it('saves the branch the hook left when Strata does not know the branch yet', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${fresh}/branch`,
            headers,
            payload: {
                branch: 'feature/new',
                from: 'master',
                confirmText: fresh,
            },
        })
        const result = response.json() as Switch
        const operation = await context.snapshots.wait(defined(result.operationId))
        await context.snapshots.preparations()
        const states = (await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${fresh}/snapshots`,
            headers,
        })).json() as Overview

        expect(result).toMatchObject({
            previous: 'master',
            action: 'saved',
        })
        expect(operation.state).toBe('done')
        expect(states.branch).toBe('feature/new')
        expect(states.snapshots.map((item) => [item.kind, item.name])).toEqual([['branch', 'master']])
    })
})
