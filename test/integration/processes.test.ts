import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, headers, rootConnection, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgHost } from './pg-helpers.js'

const database = 'strata_it_processes'
const context = testApp()

type Process = {
    id: number
    user: string
    database: string | null
    query: string | null
    waiting: string | null
    blockedBy: number[]
    blockersGuessed: boolean
    transactionSeconds: number | null
    own: boolean
}

const processes = async (connection: string): Promise<Process[]> => (await context.app.inject({
    method: 'GET',
    url: `/api/c/${connection}/server/processes`,
    headers,
})).json()

const kill = (connection: string, id: number, body: Record<string, unknown>) => context.app.inject({
    method: 'POST',
    url: `/api/c/${connection}/server/processes/${id}/kill`,
    headers,
    payload: body,
})

const until = async <T>(read: () => Promise<T | undefined>): Promise<T> => {
    for (let attempt = 0; attempt < 40; attempt++) {
        const value = await read()

        if (value !== undefined) {
            return value
        }

        await new Promise((resolve) => setTimeout(resolve, 200))
    }

    throw new Error('Timed out')
}

beforeAll(async () => {
    await createDatabase(database)
    await createPgDatabase(database)
}, 120000)

afterAll(async () => {
    await context.close()
    await dropDatabase(database)
    await dropPgDatabase(database)
})

describe('processes', () => {
    it('shows who holds the metadata lock an ALTER waits for and closes that connection', async () => {
        const holder = await rootConnection()
        const altering = await rootConnection()

        try {
            await holder.query(`USE ${database}`)
            await holder.query('BEGIN')
            await holder.query('SELECT COUNT(*) FROM settings')
            const alter = altering.query(`ALTER TABLE ${database}.settings ADD COLUMN probe int`)
            const waiting = await until(async () => (await processes('it')).find((item) => item.waiting !== null))
            const listed = await processes('it')
            const unconfirmed = await kill('it', holder.threadId, {
                connection: true,
            })
            const readOnly = await kill('ro', holder.threadId, {
                connection: true,
                confirmed: true,
            })
            const own = listed.find((item) => item.own)
            const ownKill = own === undefined ? null : await kill('it', own.id, {
                connection: true,
                confirmed: true,
            })
            const killed = await kill('it', holder.threadId, {
                connection: true,
                confirmed: true,
            })
            await alter
            const after = await processes('it')

            expect(waiting.waiting).toBe('metadata lock')
            expect(waiting.query).toContain('ADD COLUMN probe')
            expect(waiting.blockedBy[0]).toBe(holder.threadId)
            expect(waiting.blockersGuessed).toBe(true)
            expect(unconfirmed.statusCode).toBe(409)
            expect(readOnly.statusCode).toBe(403)
            expect(ownKill?.statusCode).toBe(400)
            expect(killed.statusCode, killed.body).toBe(200)
            expect(after.some((item) => item.id === holder.threadId)).toBe(false)
        } finally {
            holder.destroy()
            await altering.end()
        }
    })

    it('names the transaction holding a row lock exactly and stops only the waiting query', async () => {
        const first = await rootConnection()
        const second = await rootConnection()

        try {
            await first.query('BEGIN')
            await first.query(`UPDATE ${database}.customers SET notes = 'first' WHERE id = 1`)
            await second.query('BEGIN')
            const blocked = second.query(`UPDATE ${database}.customers SET notes = 'second' WHERE id = 1`)
                .catch((error: Error) => error)
            const waiting = await until(async () => (await processes('it'))
                .find((item) => item.id === second.threadId && item.waiting !== null))
            const stopped = await kill('it', second.threadId, {
                confirmed: true,
            })
            const outcome = await blocked

            expect(waiting.waiting).toBe('row lock')
            expect(waiting.blockedBy).toEqual([first.threadId])
            expect(waiting.blockersGuessed).toBe(false)
            expect(stopped.statusCode, stopped.body).toBe(200)
            expect(String(outcome)).toMatch(/interrupted/i)
            expect((await processes('it')).some((item) => item.id === second.threadId)).toBe(true)
        } finally {
            first.destroy()
            second.destroy()
        }
    })

    it('reads blockers from PostgreSQL and cancels a waiting query', async () => {
        const holder = new pg.Client({
            host: pgHost,
            user: 'postgres',
            database,
        })
        const waiter = new pg.Client({
            host: pgHost,
            user: 'postgres',
            database,
        })
        await holder.connect()
        await waiter.connect()
        const holderPid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
        const waiterPid = Number((await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
        await holder.query('BEGIN')
        await holder.query('LOCK TABLE customers IN ACCESS EXCLUSIVE MODE')
        const blocked = waiter.query('SELECT count(*) FROM customers').catch((error: Error) => error)
        const waiting = await until(async () => (await processes('pg'))
            .find((item) => item.id === waiterPid && item.waiting !== null))
        const stopped = await kill('pg', waiterPid, {
            confirmed: true,
        })
        const outcome = await blocked
        const lite = await processes('lite')

        expect(waiting.blockedBy).toEqual([holderPid])
        expect(waiting.waiting).toBe('relation lock')
        expect(stopped.statusCode, stopped.body).toBe(200)
        expect(String(outcome)).toMatch(/cancel/i)
        expect(lite).toEqual([])
        await holder.query('ROLLBACK')
        await holder.end()
        await waiter.end()
    })
})
