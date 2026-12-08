import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { headers, testApp } from './helpers.js'
import { createPgDatabase, dropPgDatabase, pgDatabases, pgQuery } from './pg-helpers.js'

const database = 'strata_it_pg_anon_source'
const copy = 'strata_it_pg_anon_copy'
const failed = 'strata_it_pg_anon_failed'
const context = testApp()
const base = `/api/c/pg/db/${database}`

type Rule = {
    table: string
    column: string
    rule: string
}

const anonymize = async (target: string, rules: Rule[]) => {
    const response = await context.app.inject({
        method: 'POST',
        url: `${base}/anonymize`,
        headers,
        payload: {
            target,
            rules: rules.map((rule) => ({
                ...rule,
                source: 'manual',
            })),
        },
    })

    expect(response.statusCode, response.body).toBe(200)

    return context.snapshots.wait(response.json().operationId)
}

beforeAll(async () => {
    for (const name of [copy, failed]) {
        await dropPgDatabase(name)
    }

    await createPgDatabase(database)
    await pgQuery('UPDATE customers SET email = \'same@example.com\' WHERE id IN (1, 2)', [], database)
}, 120000)

afterAll(async () => {
    await context.close()

    for (const name of [database, copy, failed]) {
        await dropPgDatabase(name)
    }
})

describe('PostgreSQL anonymized copies', () => {
    it('detects personal columns', async () => {
        const response = await context.app.inject({
            method: 'GET',
            url: `${base}/anonymize`,
            headers,
        })
        const detected = (response.json().detected as Rule[]).map((item) => `${item.table}.${item.column}:${item.rule}`)

        expect(response.statusCode).toBe(200)
        expect(detected).toEqual(expect.arrayContaining([
            'customers.email:email',
            'customers.name:fullName',
            'customers.phone:phone',
        ]))
    })

    it('copies the database and replaces personal data in the copy only', async () => {
        const operation = await anonymize(copy, [
            {
                table: 'customers',
                column: 'email',
                rule: 'email',
            },
            {
                table: 'customers',
                column: 'name',
                rule: 'fullName',
            },
            {
                table: 'customers',
                column: 'phone',
                rule: 'phone',
            },
            {
                table: 'audit.events',
                column: 'message',
                rule: 'clear',
            },
        ])
        const [summary] = await pgQuery<{
            total: number
            anonymous: number
            sameEmail: number
            nullPhones: number
            czech: number
        }>(`
            SELECT count(*)::int AS total,
                count(*) FILTER (WHERE email LIKE '%@example.test')::int AS anonymous,
                count(DISTINCT email) FILTER (WHERE id IN (1, 2))::int AS "sameEmail",
                count(*) FILTER (WHERE phone IS NULL)::int AS "nullPhones",
                count(*) FILTER (WHERE name ~ '^[A-ZÁ-Ž][a-zá-ž]+ [A-ZČŘŠŽ][a-záčďéěíňóřšťúůýž]+$')::int AS czech
            FROM customers
        `, [], copy)
        const [source] = await pgQuery<{
            nullPhones: number
            email: string
        }>(`
            SELECT count(*) FILTER (WHERE phone IS NULL)::int AS "nullPhones",
                max(email) FILTER (WHERE id = 1) AS email
            FROM customers
        `, [], database)
        const [copied] = await pgQuery<{
            email: string
        }>('SELECT email FROM customers WHERE id = 1', [], copy)
        const phones = await pgQuery<{
            phone: string
        }>('SELECT phone FROM customers WHERE phone IS NOT NULL LIMIT 3', [], copy)

        expect(operation.error).toBeNull()
        expect(operation.state).toBe('done')
        expect(summary).toEqual({
            total: 5000,
            anonymous: 5000,
            sameEmail: 1,
            nullPhones: source.nullPhones,
            czech: 5000,
        })
        expect(source.email).toBe('same@example.com')
        expect(copied.email).toMatch(/^[a-z]+\.[a-z]+\.[0-9a-f]{16}@example\.test$/)
        expect(phones.every((row) => /^\+420 \d{3} \d{3} \d{3}$/.test(row.phone))).toBe(true)
        expect(await pgQuery('SELECT count(*)::int AS kept FROM audit.events WHERE message <> \'\'', [], copy))
            .toEqual([
                {
                    kept: 0,
                },
            ])
    })

    it('removes the copy again when a rule cannot be applied', async () => {
        const operation = await anonymize(failed, [
            {
                table: 'customers',
                column: 'created_at',
                rule: 'clear',
            },
        ])

        expect(operation.state).toBe('rolled-back')
        expect(operation.error).toContain('timestamp')
        expect(await pgDatabases(failed)).toEqual([])
    })
})
