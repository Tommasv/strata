import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dropDatabase, headers, query, testApp } from './helpers.js'

const target = 'strata_it_safe_copy'
const ruled = 'strata_it_safe_copy_rules'
const dump = readFileSync(new URL('../fixtures/mysql8-shop.sql', import.meta.url))
const originalEmails = /demo-mail\.test/i
const context = testApp()

type Report = {
    columns: Array<{
        table: string
        column: string
        rule: string
        source: string
        values: number
    }>
    tables: Array<{
        table: string
        rows: number
    }>
    suspects: Array<{
        table: string
        column: string
        reason: string
    }>
    missing: Array<{
        table: string
        column: string
    }>
    kept: Array<{
        table: string
        column: string
    }>
}

const importDump = async (database: string, extraHeaders: Record<string, string> = {}) => {
    const response = await context.app.inject({
        method: 'POST',
        url: `/api/c/it/db/${database}/import`,
        headers: {
            ...headers,
            'content-type': 'application/octet-stream',
            'x-strata-confirm': database,
            'x-strata-anonymize': '1',
            'x-strata-anonymized-state': '1',
            ...extraHeaders,
        },
        payload: dump,
    })

    expect(response.statusCode, response.body).toBe(200)

    return response.json() as {
        anonymized: Report
        stateSaved: boolean
    }
}

const companyIdValid = (value: string): boolean => {
    const digits = [...value].map(Number)
    const sum = digits.slice(0, 7).reduce((total, digit, index) => total + digit * (8 - index), 0)

    return /^\d{8}$/.test(value) && (11 - sum % 11) % 10 === digits[7]
}

const key = (item: {
    table: string
    column: string
}): string => `${item.table}.${item.column}`

beforeAll(async () => {
    for (const name of [target, ruled]) {
        await dropDatabase(name)
        await query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    }
})

afterAll(async () => {
    await context.close()

    for (const name of [target, ruled]) {
        await dropDatabase(name)
    }
})

describe('anonymized import of a MySQL 8 dump', () => {
    let result: Awaited<ReturnType<typeof importDump>>

    beforeAll(async () => {
        result = await importDump(target)
    }, 120000)

    it('replaces the recognised personal columns before the tables reach the database', async () => {
        const replaced = result.anonymized.columns.map((item) => `${key(item)}:${item.rule}`)

        expect(replaced).toEqual(expect.arrayContaining([
            'companies.ico:companyId',
            'companies.dic:vatId',
            'companies.bank_account:bankAccount',
            'companies.iban:iban',
            'customers.first_name:firstName',
            'customers.last_name:lastName',
            'customers.email:email',
            'customers.phone:phone',
            'customers.street:street',
            'customers.city:city',
            'customers.zip:zip',
            'customers.birth_date:birthDate',
            'customers.password:password',
            'customers.api_token:token',
            'orders.billing_name:fullName',
            'orders.billing_email:email',
            'orders.delivery_phone:phone',
            'orders.remote_addr:ip',
        ]))

        const customers = await query<Record<string, string | null>>(`SELECT * FROM ${target}.customers ORDER BY id`)
        const orders = await query<Record<string, string | null>>(`SELECT * FROM ${target}.orders ORDER BY id`)
        const companies = await query<Record<string, string | null>>(`SELECT * FROM ${target}.companies ORDER BY id`)
        const replacedText = JSON.stringify([
            customers.map(({ first_name, last_name, email, phone, street, password, api_token }) =>
                [first_name, last_name, email, phone, street, password, api_token]),
            orders.map(({ billing_name, billing_email, delivery_phone, remote_addr }) =>
                [billing_name, billing_email, delivery_phone, remote_addr]),
            companies.map(({ ico, dic, bank_account, iban }) => [ico, dic, bank_account, iban]),
        ])

        expect(replacedText).not.toMatch(originalEmails)
        expect(replacedText).not.toContain('Vymyšlená')
        expect(replacedText).not.toContain('601 111 222')
        expect(replacedText).not.toContain('12345679')
        expect(replacedText).not.toContain('192.0.2.10')
        expect(customers.every((row) => String(row.email).endsWith('@example.test'))).toBe(true)
        expect(customers[2].birth_date).toBeNull()
        expect(customers[4].phone).toBeNull()
        expect(customers[2].note).toBe('')
    })

    it('gives the same replacement for the same original everywhere and keeps unique columns unique', async () => {
        const customers = await query<Record<string, string | null>>(`SELECT * FROM ${target}.customers ORDER BY id`)
        const orders = await query<Record<string, string | null>>(`SELECT * FROM ${target}.orders ORDER BY id`)
        const companies = await query<Record<string, string | null>>(`SELECT * FROM ${target}.companies ORDER BY id`)

        expect(orders[0].billing_email).toBe(customers[0].email)
        expect(orders[2].billing_email).toBe(customers[0].email)
        expect(orders[1].billing_email).toBe(customers[1].email)
        expect(customers[3].phone).toBe(customers[0].phone)
        expect(orders[0].delivery_phone).toBe(customers[0].phone)
        expect(orders[3].delivery_phone).toBe(customers[5].phone)
        expect(customers[3].first_name).toBe(customers[0].first_name)
        expect(orders[0].billing_name).toBe(orders[2].billing_name)
        expect(new Set(customers.map((row) => row.email)).size).toBe(customers.length)
        expect(new Set(customers.map((row) => row.api_token).filter((value) => value !== null)).size).toBe(5)
        expect(customers.every((row) => row.api_token === null || String(row.api_token).length === 40)).toBe(true)
        expect(new Set(companies.map((row) => row.ico)).size).toBe(3)
        expect(companies.every((row) => companyIdValid(String(row.ico)))).toBe(true)
        expect(companies.every((row) => /^CZ\d{8}$/.test(String(row.dic)))).toBe(true)
        expect(companies[2].bank_account).toBeNull()
    })

    it('reports counts and the suspicious columns that stayed, without any value', () => {
        const report = result.anonymized

        expect(report.columns.find((item) => key(item) === 'customers.email')?.values).toBe(6)
        expect(report.columns.find((item) => key(item) === 'customers.phone')?.values).toBe(5)
        expect(report.columns.find((item) => key(item) === 'orders.billing_email')?.values).toBe(4)
        expect(report.tables.find((item) => item.table === 'customers')?.rows).toBe(6)
        expect(report.suspects.map(key)).toEqual(expect.arrayContaining([
            'customers.contact',
            'customers.note',
            'audit_log.payload',
        ]))
        expect(report.suspects.find((item) => key(item) === 'audit_log.payload')).toMatchObject({
            reason: 'data',
            matches: 2,
            sampled: 2,
        })
        expect(JSON.stringify(report)).not.toMatch(/demo-mail|601 ?111|12345679|Vymyšlen|\$2y\$/)
    })

    it('keeps triggers, saves a state and leaves no working database behind', async () => {
        const [audit] = await query<{
            total: string
        }>(`SELECT COUNT(*) AS total FROM ${target}.audit_log`)
        const triggers = await query<{
            name: string
        }>('SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?', [target])
        const staging = await query<{
            name: string
        }>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ?', [
            '\\_\\_strata\\_anon\\_%',
        ])
        const states = (await context.app.inject({
            method: 'GET',
            url: `/api/c/it/db/${target}/snapshots`,
            headers,
        })).json().snapshots as Array<{
            name: string
        }>
        const databases = (await context.app.inject({
            method: 'GET',
            url: '/api/c/it/databases',
            headers,
        })).json() as Array<{
            name: string
        }>

        expect(Number(audit.total)).toBe(2)
        expect(triggers.map((row) => row.name)).toEqual(['customers_audit'])
        expect(staging).toEqual([])
        expect(result.stateSaved).toBe(true)
        expect(states.map((item) => item.name)).toContain('Anonymized import')
        expect(databases.some((item) => item.name.startsWith('__strata'))).toBe(false)
    })
})

describe('anonymized import with a rules file', () => {
    it('follows the file, keeps what it marks and reports columns it does not find', async () => {
        const rules = [
            'tables:',
            '  customers:',
            '    contact: clear',
            '    note: clear',
            '    city: keep',
            '  audit_log:',
            '    payload: keep',
            '  removed_table:',
            '    email: email',
            '',
        ].join('\n')
        const stored = await context.app.inject({
            method: 'POST',
            url: '/api/anonymize-rules',
            headers,
            payload: {
                text: rules,
            },
        })

        expect(stored.statusCode, stored.body).toBe(200)

        const { anonymized } = await importDump(ruled, {
            'x-strata-anonymize-rules': stored.json().id,
        })
        const customers = await query<Record<string, string | null>>(`SELECT * FROM ${ruled}.customers ORDER BY id`)

        expect(anonymized.columns.filter((item) => item.source === 'file').map(key).sort())
            .toEqual(['customers.contact', 'customers.note'])
        expect(anonymized.kept.map(key).sort()).toEqual(['audit_log.payload', 'customers.city'])
        expect(anonymized.missing.map(key)).toEqual(['removed_table.email'])
        expect(anonymized.suspects).toEqual([])
        expect(customers.map((row) => row.city)).toEqual(['Brno', 'Praha', 'Ostrava', 'Brno', null, 'Plzeň'])
        expect(customers.every((row) => row.contact === null || row.contact === '')).toBe(true)
    })

    it('refuses an unknown rule in the file', async () => {
        const response = await context.app.inject({
            method: 'POST',
            url: '/api/anonymize-rules',
            headers,
            payload: {
                text: 'tables:\n  customers:\n    email: scramble\n',
            },
        })

        expect(response.statusCode).toBe(400)
        expect(response.json().error).toContain('Unknown rule scramble')
    })
})
