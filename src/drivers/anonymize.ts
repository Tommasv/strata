import { randomBytes } from 'node:crypto'
import type { Column } from './types.js'

export const anonymizeRules = [
    'email',
    'phone',
    'firstName',
    'lastName',
    'fullName',
    'street',
    'city',
    'zip',
    'ip',
    'birthDate',
    'password',
    'iban',
    'clear',
] as const

export type AnonymizeRule = typeof anonymizeRules[number]

export type ColumnRule = {
    table: string
    column: string
    rule: AnonymizeRule
}

export type DetectedColumn = ColumnRule & {
    columnType: string
}

export const textTypes = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'])

const dateTypes = new Set(['date', 'datetime', 'timestamp'])

const personTables = new RegExp([
    'user',
    'customer',
    'person',
    'people',
    'contact',
    'client',
    'member',
    'employee',
    'account',
    'order',
    'invoice',
    'address',
    'billing',
    'delivery',
    'shipping',
    'subscriber',
    'newsletter',
    'zakaznik',
    'uzivatel',
    'osob',
    'kontakt',
    'objednav',
    'faktur',
    'adres',
    'clen',
    'zamestnan',
].join('|'), 'i')

const patterns: Array<{
    rule: AnonymizeRule
    pattern: RegExp
    personTablesOnly?: boolean
    dates?: boolean
}> = [
    {
        rule: 'email',
        pattern: /e-?mail/i,
    },
    {
        rule: 'phone',
        pattern: /phone|^tel$|telefon|mobil|gsm|_tel$/i,
    },
    {
        rule: 'password',
        pattern: /^(password|passwd|pass|password_hash|heslo)$/i,
    },
    {
        rule: 'firstName',
        pattern: /^(first_?name|given_?name|forename|jmeno|krestni_?jmeno)$/i,
    },
    {
        rule: 'lastName',
        pattern: /^(last_?name|surname|family_?name|prijmeni)$/i,
    },
    {
        rule: 'fullName',
        pattern: /^(full_?name|name|(contact|customer|billing|delivery|shipping)_?name|jmeno_?prijmeni)$/i,
        personTablesOnly: true,
    },
    {
        rule: 'street',
        pattern: /street|address_?(line)?_?\d?$|^address$|ulice|adresa/i,
    },
    {
        rule: 'city',
        pattern: /^(city|town|mesto|obec)$|_city$/i,
    },
    {
        rule: 'zip',
        pattern: /zip|post_?code|^psc$|_psc$/i,
    },
    {
        rule: 'ip',
        pattern: /(^|_)ip(_?address)?$|remote_?addr/i,
    },
    {
        rule: 'birthDate',
        pattern: /birth|narozen/i,
        dates: true,
    },
    {
        rule: 'iban',
        pattern: /iban|account_?number|bank_?account|cislo_?uctu/i,
    },
]

export const detectColumns = (tables: Map<string, Column[]>): DetectedColumn[] => {
    const result: DetectedColumn[] = []

    for (const [table, columns] of tables) {
        for (const column of columns) {
            if (column.generated) {
                continue
            }

            const isText = textTypes.has(column.dataType)
            const isDate = dateTypes.has(column.dataType)
            const match = patterns.find((item) => item.pattern.test(column.name)
                && (item.dates === true ? isDate : isText)
                && (item.personTablesOnly !== true || personTables.test(table)))

            if (match !== undefined) {
                result.push({
                    table,
                    column: column.name,
                    rule: match.rule,
                    columnType: column.columnType,
                })
            }
        }
    }

    return result
}

export const newSalt = (): string => randomBytes(8).toString('hex')
