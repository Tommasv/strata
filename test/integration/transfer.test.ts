import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, fingerprint, headers, query, testApp } from './helpers.js'

const database = 'strata_it_transfer'
const copy = 'strata_it_transfer_copy'
const anonymized = 'strata_it_transfer_anon'
const chunked = 'strata_it_transfer_chunks'
const pulled = 'strata_it_transfer_pulled'
const people = [
    'CREATE TABLE people (id int PRIMARY KEY, email varchar(190), full_name varchar(120), phone varchar(32),',
    '    note text);',
    'INSERT INTO people VALUES (1, \'jan.novak@example.com\', \'Jan Novak\', \'+420 777 111 222\', \'keep\'),',
    '    (2, \'eva.mala@example.com\', \'Eva Mala\', NULL, \'keep too\');',
    '',
].join('\n')
const context = testApp()

const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: Buffer | Record<string, unknown>,
    extraHeaders: Record<string, string> = {}) => context.app.inject({
    method,
    url,
    headers: {
        ...headers,
        ...Buffer.isBuffer(payload) ? {
            'content-type': 'application/octet-stream',
        } : {},
        ...extraHeaders,
    },
    ...payload === undefined ? {} : {
        payload,
    },
})

const uploadInChunks = async (body: string, size: number): Promise<string> => {
    const file = Buffer.from(body)
    const { id } = (await send('POST', '/api/uploads', {
        name: 'dump.sql',
        size: file.length,
    })).json()

    for (let offset = 0; offset < file.length; offset += size) {
        const response = await send('PUT', `/api/uploads/${id}?offset=${offset}`, file.subarray(offset, offset + size))
        expect(response.statusCode, response.body).toBe(200)
    }

    return id
}

const finished = async (importId: string): Promise<Record<string, unknown>> => {
    for (;;) {
        const state = (await send('GET', `/api/imports/${importId}`)).json()

        if (state.state !== 'running') {
            return state
        }

        await new Promise((resolve) => setTimeout(resolve, 50))
    }
}

beforeAll(async () => {
    await createDatabase(database)
    await dropDatabase(copy)
    await query(`CREATE DATABASE ${copy} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await dropDatabase(anonymized)
    await query(`CREATE DATABASE ${anonymized} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await dropDatabase(chunked)
    await query(`CREATE DATABASE ${chunked} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await dropDatabase(pulled)
    await query(`CREATE DATABASE ${pulled} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropDatabase(copy)
    await dropDatabase(anonymized)
    await dropDatabase(chunked)
    await dropDatabase(pulled)
})

describe('export and import', () => {
    it('dumps a database and imports it into another one', async () => {
        const dump = await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${database}/export?compression=gzip`,
            headers,
        })
        expect(dump.statusCode).toBe(200)
        expect(dump.headers['content-disposition']).toMatch(/strata_it_transfer-.*\.sql\.gz/)
        const before = await fingerprint(database)
        const sql = gunzipSync(dump.rawPayload).toString('utf8')

        const unconfirmed = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${copy}/import`,
            headers: {
                ...headers,
                'content-type': 'application/octet-stream',
            },
            payload: Buffer.from(sql),
        })
        const imported = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${copy}/import`,
            headers: {
                ...headers,
                'content-type': 'application/octet-stream',
                'x-strata-confirm': copy,
            },
            payload: Buffer.from(sql),
        })

        expect(sql).toMatch(/^USE `strata_it_transfer`;/m)
        expect(unconfirmed.statusCode).toBe(409)
        expect(imported.statusCode, imported.body).toBe(200)
        const source = await fingerprint(database)
        expect(source).toEqual(before)
        const target = await fingerprint(copy)
        expect(Object.keys(target)).toEqual(Object.keys(source))

        for (const key of Object.keys(source).filter((item) => item.startsWith('table:'))) {
            expect((target[key] as {
                checksum: string
            }).checksum).toBe((source[key] as {
                checksum: string
            }).checksum)
        }
    })

    it('anonymizes recognised personal data right after an import', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${anonymized}/import`,
            headers: {
                ...headers,
                'content-type': 'application/octet-stream',
                'x-strata-confirm': anonymized,
                'x-strata-anonymize': '1',
            },
            payload: Buffer.from(people),
        })
        const rows = await query<{
            email: string
            full_name: string
            phone: string | null
            note: string
        }>(`SELECT email, full_name, phone, note FROM ${anonymized}.people ORDER BY id`)

        expect(response.statusCode, response.body).toBe(200)
        expect(response.json().anonymized.columns).toEqual(expect.arrayContaining([
            expect.objectContaining({
                table: 'people',
                column: 'email',
                rule: 'email',
                values: 2,
            }),
            expect.objectContaining({
                table: 'people',
                column: 'full_name',
                rule: 'fullName',
                values: 2,
            }),
        ]))
        expect(response.json().anonymized.suspects).toEqual([
            expect.objectContaining({
                table: 'people',
                column: 'note',
                reason: 'name',
            }),
        ])
        expect(rows.map((row) => row.email).every((email) => email.endsWith('@example.test'))).toBe(true)
        expect(rows.map((row) => row.email)).not.toContain('jan.novak@example.com')
        expect(rows.map((row) => row.full_name)).not.toContain('Jan Novak')
        expect(rows[0].phone).not.toBe('+420 777 111 222')
        expect(rows[1].phone).toBeNull()
        expect(rows.map((row) => row.note)).toEqual(['keep', 'keep too'])
    })

    it('exports rows as CSV, JSON and SQL with filters', async () => {
        const filters = encodeURIComponent(JSON.stringify([
            {
                column: 'id',
                operator: 'lte',
                value: '3',
            },
        ]))
        const csv = await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${database}/tables/customers/export?format=csv&filters=${filters}`,
            headers,
        })
        const json = await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${database}/tables/settings/export?format=json`,
            headers,
        })
        const sql = await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${database}/tables/settings/export?format=sql`,
            headers,
        })

        expect(csv.body.split('\n').filter((line) => line !== '')).toHaveLength(4)
        expect(csv.body.split('\n')[0]).toBe('id,email,name,phone,country,created_at,notes')
        expect(json.json()).toContainEqual({
            name: 'logo',
            value: null,
            payload: '0x89504e470d0a1a0a',
        })
        expect(sql.body).toContain('X\'89504e470d0a1a0a\'')
    })

    it('imports a file uploaded in chunks in the background and resumes after a lost chunk', async () => {
        const file = Buffer.from(people)
        const { id } = (await send('POST', '/api/uploads', {
            name: 'people.sql',
            size: file.length,
        })).json()
        const first = await send('PUT', `/api/uploads/${id}?offset=0`, file.subarray(0, 100))
        const skipped = await send('PUT', `/api/uploads/${id}?offset=200`, file.subarray(200, 300))
        const status = (await send('GET', `/api/uploads/${id}`)).json()
        const rest = await send('PUT', `/api/uploads/${id}?offset=${status.received}`, file.subarray(100))
        const started = await send('POST', `/api/c/it/db/${chunked}/import`, undefined, {
            'x-strata-confirm': chunked,
            'x-strata-import-id': 'chunked-import',
            'x-strata-upload': id,
        })
        const state = await finished(started.json().importId)
        const again = await send('POST', `/api/c/it/db/${chunked}/import`, undefined, {
            'x-strata-confirm': chunked,
            'x-strata-upload': id,
        })
        const rows = await query(`SELECT id FROM ${chunked}.people ORDER BY id`)

        expect(first.statusCode).toBe(200)
        expect(skipped.statusCode).toBe(409)
        expect(status).toMatchObject({
            received: 100,
            size: file.length,
        })
        expect(rest.json().received).toBe(file.length)
        expect(started.statusCode, started.body).toBe(200)
        expect(state).toMatchObject({
            state: 'done',
            result: {
                bytes: file.length,
            },
        })
        expect(again.statusCode).toBe(404)
        expect(rows).toEqual([{
            id: 1,
        }, {
            id: 2,
        }])
    })

    it('reports a failed background import and reads uploaded CSV and slow logs', async () => {
        const broken = await send('POST', `/api/c/it/db/${chunked}/import`, undefined, {
            'x-strata-confirm': chunked,
            'x-strata-import-id': 'broken-import',
            'x-strata-upload': await uploadInChunks('CREATE TABLE broken (id int);\nINSERT INTO nowhere VALUES (1);\n',
                7),
        })
        const failed = await finished(broken.json().importId)
        const csv = await send('POST', `/api/c/it/db/${database}/tables/settings/import-csv?confirmed=1`, {}, {
            'x-strata-upload': await uploadInChunks('name,value\nchunked_a,1\n', 5),
        })
        const tooBig = await send('POST', '/api/uploads', {
            name: 'huge.sql',
            size: 1024 ** 5,
        })

        expect(failed.state).toBe('failed')
        expect(failed.error).toContain('nowhere')
        expect(csv.json().inserted).toBe(1)
        expect(tooBig.statusCode).toBe(400)
        expect(tooBig.json().error).toMatch(/free disk space/)
    })

    it('imports CSV rows in one transaction', async () => {
        const csv = 'name,value\nimported_a,"quoted, value"\nimported_b,\n'
        const response = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${database}/tables/settings/import-csv?confirmed=1`,
            headers: {
                ...headers,
                'content-type': 'application/octet-stream',
            },
            payload: Buffer.from(csv),
        })
        const rows = await query<{
            name: string
            value: string | null
        }>(
            `SELECT name, value FROM ${database}.settings WHERE name LIKE 'imported%' ORDER BY name`,
        )
        const broken = await context.app.inject({
            method: 'POST',
            url: `/api/c/it/db/${database}/tables/settings/import-csv?confirmed=1`,
            headers: {
                ...headers,
                'content-type': 'application/octet-stream',
            },
            payload: Buffer.from('name,value\nimported_c,1\nimported_d\n'),
        })
        const after = await query(`SELECT name FROM ${database}.settings WHERE name = 'imported_c'`)

        expect(response.json().inserted).toBe(2)
        expect(rows).toEqual([
            {
                name: 'imported_a',
                value: 'quoted, value',
            },
            {
                name: 'imported_b',
                value: null,
            },
        ])
        expect(broken.statusCode).toBe(400)
        expect(after).toHaveLength(0)
    })

    it('replaces a database with a copy from another connection', async () => {
        await query(`CREATE TABLE ${pulled}.leftover (id int PRIMARY KEY)`)
        const pull = (body: Record<string, unknown>) => send('POST', `/api/c/it/db/${pulled}/pull`, {
            source: 'ro',
            sourceDatabase: database,
            importId: `pull-${Math.random().toString(36).slice(2)}`,
            ...body,
        })
        const unconfirmed = await pull({})
        const otherKind = await pull({
            source: 'pg',
            sourceDatabase: 'postgres',
            confirmText: pulled,
        })
        const itself = await pull({
            source: 'it',
            sourceDatabase: pulled,
            confirmText: pulled,
        })
        const unknown = await pull({
            source: 'nowhere',
            confirmText: pulled,
        })
        const intoReadOnly = await send('POST', `/api/c/ro/db/${pulled}/pull`, {
            source: 'it',
            sourceDatabase: database,
            importId: 'pull-read-only',
            confirmText: pulled,
        })
        const started = await pull({
            confirmText: pulled,
            saveState: true,
        })
        const state = await finished(started.json().importId)
        const states = (await send('GET', `/api/c/it/db/${pulled}/snapshots`)).json() as {
            snapshots: Array<{
                id: string
                name: string
            }>
        }

        expect(unconfirmed.statusCode).toBe(409)
        expect(otherKind.statusCode).toBe(400)
        expect(otherKind.json().error).toMatch(/same kind/)
        expect(itself.statusCode).toBe(400)
        expect(unknown.statusCode).toBe(404)
        expect(intoReadOnly.statusCode).toBe(403)
        expect(started.statusCode, started.body).toBe(200)
        expect(state.state, JSON.stringify(state)).toBe('done')
        expect(await fingerprint(pulled)).toEqual(await fingerprint(database))
        expect(states.snapshots.map((item) => item.name)).toContain(`Before copying ${database} from Read only`)

        for (const saved of states.snapshots) {
            const removed = await send('POST', `/api/c/it/db/${pulled}/snapshots/${saved.id}/delete`, {
                confirmed: true,
            })
            expect(removed.statusCode, removed.body).toBe(200)
        }
    })

    it('copies a table into another database of the same server', async () => {
        const change = (target: string) => send('POST', `/api/c/it/db/${database}/tables/settings/alter`, {
            change: {
                operation: 'copyTable',
                name: 'settings',
                withData: true,
                database: target,
            },
            confirmed: true,
        })
        const copied = await change(chunked)
        const missing = await change('strata_it_nowhere')
        const outside = await change('mysql')
        const rows = await query<{
            total: number
        }>(`SELECT (SELECT COUNT(*) FROM ${chunked}.settings) - (SELECT COUNT(*) FROM ${database}.settings) AS total`)

        expect(copied.statusCode, copied.body).toBe(200)
        expect(copied.json().sql).toContain(`CREATE TABLE \`${chunked}\`.\`settings\` LIKE`)
        expect(rows[0].total).toBe(0)
        expect(missing.statusCode).toBe(404)
        expect(outside.statusCode).toBe(403)
        await query(`DROP TABLE ${chunked}.settings`)
    })

    it('exports only the structure, only the rows or only the chosen tables', async () => {
        const dump = (query: string) => send('GET', `/api/c/it/db/${database}/export?compression=none&${query}`)
        const structure = await dump('content=structure')
        const data = await dump('content=data&table=settings&table=customers')
        const single = await dump('table=settings')
        const unknown = await dump('table=nowhere')
        const wrong = await dump('content=everything')

        expect(structure.statusCode).toBe(200)
        expect(structure.headers['content-disposition']).toMatch(/strata_it_transfer-structure-.*\.sql"/)
        expect(structure.body).toContain('CREATE TABLE `customers`')
        expect(structure.body).not.toMatch(/^INSERT INTO/m)
        expect(structure.body).toContain('CREATE DEFINER')
        expect(data.body).not.toContain('CREATE TABLE')
        expect(data.body).not.toContain('TRIGGER')
        expect(data.body).toContain('INSERT INTO `settings`')
        expect(data.body).toContain('INSERT INTO `customers`')
        expect(data.body).not.toContain('INSERT INTO `orders`')
        expect(single.headers['content-disposition']).toMatch(/strata_it_transfer-settings-/)
        expect(single.body).toContain('CREATE TABLE `settings`')
        expect(single.body).not.toContain('CREATE TABLE `customers`')
        expect(single.body).not.toMatch(/^USE /m)
        expect(unknown.statusCode).toBe(404)
        expect(wrong.statusCode).toBe(400)
    })
})
