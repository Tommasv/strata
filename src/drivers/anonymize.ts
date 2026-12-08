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
    'token',
    'iban',
    'bankAccount',
    'companyId',
    'vatId',
    'clear',
] as const

export type AnonymizeRule = typeof anonymizeRules[number]

export type ColumnRule = {
    table: string
    column: string
    rule: AnonymizeRule
}

export const ruleSources = ['name', 'data', 'file', 'manual'] as const

export type RuleSource = typeof ruleSources[number]

export type DetectedColumn = ColumnRule & {
    columnType: string
    source: 'name' | 'data'
}

export type SuspectColumn = {
    table: string
    column: string
    reason: 'name' | 'data'
    matches: number
    sampled: number
}

export type AnonymizedColumnReport = ColumnRule & {
    source: RuleSource
    values: number
    uniqueSuffix: boolean
}

export type SourcedRule = ColumnRule & {
    source: RuleSource
}

export type AnonymizeResult = {
    columns: AnonymizedColumnReport[]
    tables: Array<{
        table: string
        rows: number
    }>
}

export type ColumnName = {
    table: string
    column: string
}

export type AnonymizeReport = AnonymizeResult & {
    suspects: SuspectColumn[]
    missing: ColumnRule[]
    kept: ColumnName[]
}

export type ColumnSamples = Map<string, string[]>

export type ResolvedRules = {
    rules: SourcedRule[]
    missing: ColumnRule[]
    kept: ColumnName[]
}

export type RuleResolver = (columns: Map<string, Column[]>, samples: ColumnSamples) => ResolvedRules

export const sampleKey = (table: string, column: string): string => `${table}\u0000${column}`

export const sampleLimit = 200

export const sampleScan = 20000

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
    'author',
    'partner',
    'supplier',
    'zakaznik',
    'uzivatel',
    'osob',
    'kontakt',
    'objednav',
    'faktur',
    'adres',
    'clen',
    'zamestnan',
    'dodavatel',
    'odberatel',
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
        pattern: /phone|^tel$|telefon|mobil|gsm|_tel$|^fax$|_fax$/i,
    },
    {
        rule: 'password',
        pattern: /^(password|passwd|pass|pwd|heslo)(_?(hash|digest|encrypted))?$|_password(_hash)?$/i,
    },
    {
        rule: 'token',
        pattern: new RegExp(`(${['token', 'secret', 'api_?key', 'access_?key', 'private_?key', 'auth_?key',
            'session_?id', 'reset_?code', 'verification_?code', 'otp_?secret', 'totp_?secret'].join('|')})$`, 'i'),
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
        pattern: new RegExp(`^(full_?name|name|(${['contact', 'customer', 'billing', 'delivery', 'shipping',
            'recipient', 'person'].join('|')})_?name|jmeno_?prijmeni|cele_?jmeno)$`, 'i'),
        personTablesOnly: true,
    },
    {
        rule: 'street',
        pattern: /street|address_?(line)?_?\d?$|^address$|ulice|adresa/i,
    },
    {
        rule: 'city',
        pattern: /^(city|town|mesto|obec)$|_city$|_mesto$/i,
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
        pattern: /iban/i,
    },
    {
        rule: 'bankAccount',
        pattern: /account_?number|bank_?account|cislo_?uctu|^ucet$|_ucet$/i,
    },
    {
        rule: 'companyId',
        pattern: /^(ico|ic|company_?(id_?)?(no|number)|reg(istration)?_?(no|number)|crn|business_?id)$|_ico$/i,
    },
    {
        rule: 'vatId',
        pattern: /^(dic|vat(_?(id|number|no))?|tax_?(id|number|no)|ic_?dph)$|_dic$|_vat(_?(id|number))?$/i,
    },
]

const ignoredTokenNames = /_(type|expires?|expir\w*|at|count|length|ttl)$|^token_type$/i

const suspectNames = new RegExp(['note', 'comment', 'descr', 'message', 'remark', 'text', 'body', 'content', 'data',
    'json', 'meta', 'info', 'detail', 'extra', 'payload', 'poznam', 'popis', 'zprav', 'vzkaz'].join('|'), 'i')

const companyIdValid = (value: string): boolean => {
    if (! /^\d{8}$/.test(value)) {
        return false
    }

    const digits = [...value].map(Number)
    const sum = digits.slice(0, 7).reduce((total, digit, index) => total + digit * (8 - index), 0)

    return (11 - sum % 11) % 10 === digits[7]
}

const valueMatchers: Array<{
    rule: AnonymizeRule
    test: (value: string) => boolean
}> = [
    {
        rule: 'password',
        test: (value) => /^\$(2[abxy]?|argon2(id|i|d)|5|6|y)\$/.test(value),
    },
    {
        rule: 'email',
        test: (value) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value),
    },
    {
        rule: 'iban',
        test: (value) => /^[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}$/.test(value),
    },
    {
        rule: 'bankAccount',
        test: (value) => /^(\d{1,6}-)?\d{2,10}\/\d{4}$/.test(value),
    },
    {
        rule: 'vatId',
        test: (value) => /^(CZ|SK)\d{8,10}$/.test(value),
    },
    {
        rule: 'companyId',
        test: companyIdValid,
    },
    {
        rule: 'ip',
        test: (value) => /^(\d{1,3}\.){3}\d{1,3}$/.test(value) || /^[0-9a-f:]+:[0-9a-f:]+$/i.test(value),
    },
    {
        rule: 'phone',
        test: (value) => /^\+?[\d\s()./-]{9,20}$/.test(value) && value.replace(/\D/g, '').length >= 9,
    },
    {
        rule: 'token',
        test: (value) => /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(value)
            || (/^[A-Za-z0-9_\-+/=]{32,}$/.test(value) && /\d/.test(value) && /[a-z]/i.test(value)),
    },
]

const embedded = /[^@\s]+@[^@\s]+\.[a-z]{2,}|\+?\d[\d ]{8,14}\d/i

const classify = (values: string[]): AnonymizeRule | null => {
    const filled = values.map((value) => value.trim()).filter((value) => value !== '')

    if (filled.length < 3) {
        return null
    }

    const match = valueMatchers.find((matcher) => filled.filter(matcher.test).length >= filled.length * 0.8)

    return match?.rule ?? null
}

const byName = (table: string, column: Column): AnonymizeRule | null => {
    const isText = textTypes.has(column.dataType)
    const isDate = dateTypes.has(column.dataType)
    const match = patterns.find((item) => item.pattern.test(column.name)
        && (item.dates === true ? isDate : isText)
        && (item.personTablesOnly !== true || personTables.test(table))
        && (item.rule !== 'token' || ! ignoredTokenNames.test(column.name)))

    return match?.rule ?? null
}

export const sampledColumns = (tables: Map<string, Column[]>): Map<string, string[]> => {
    const result = new Map<string, string[]>()

    for (const [table, columns] of tables) {
        const names = columns.filter((column) => ! column.generated && textTypes.has(column.dataType))
            .map((column) => column.name)

        if (names.length > 0) {
            result.set(table, names)
        }
    }

    return result
}

export const detectColumns = (tables: Map<string, Column[]>, samples: ColumnSamples = new Map()):
    DetectedColumn[] => {
    const result: DetectedColumn[] = []

    for (const [table, columns] of tables) {
        for (const column of columns) {
            if (column.generated) {
                continue
            }

            const named = byName(table, column)
            const sampled = named === null && textTypes.has(column.dataType)
                ? classify(samples.get(sampleKey(table, column.name)) ?? [])
                : null
            const rule = named ?? sampled

            if (rule !== null) {
                result.push({
                    table,
                    column: column.name,
                    rule,
                    columnType: column.columnType,
                    source: named === null ? 'data' : 'name',
                })
            }
        }
    }

    return result
}

export const findSuspects = (
    tables: Map<string, Column[]>,
    samples: ColumnSamples,
    decided: ColumnName[],
): SuspectColumn[] => {
    const ruled = new Set(decided.map((item) => sampleKey(item.table, item.column)))
    const detected = new Set(detectColumns(tables, samples).map((item) => sampleKey(item.table, item.column)))
    const result: SuspectColumn[] = []

    for (const [table, columns] of tables) {
        for (const column of columns) {
            const key = sampleKey(table, column.name)

            if (column.generated || ruled.has(key) || ! textTypes.has(column.dataType)) {
                continue
            }

            const values = (samples.get(key) ?? []).filter((value) => value.trim() !== '')
            const matches = values.filter((value) => embedded.test(value)
                || valueMatchers.some((matcher) => matcher.test(value.trim()))).length

            if (detected.has(key) || matches > 0 || suspectNames.test(column.name)) {
                result.push({
                    table,
                    column: column.name,
                    reason: detected.has(key) || matches > 0 ? 'data' : 'name',
                    matches,
                    sampled: values.length,
                })
            }
        }
    }

    return result
}

export const isUniqueColumn = (column: Column): boolean => column.key === 'PRI' || column.key === 'UNI'

export const smallOutputRules = new Set<AnonymizeRule>([
    'phone',
    'firstName',
    'lastName',
    'fullName',
    'street',
    'city',
    'zip',
    'ip',
    'birthDate',
    'companyId',
    'vatId',
    'bankAccount',
    'password',
    'clear',
])

export const maleFirstNames = ['Jan', 'Petr', 'Martin', 'Tomáš', 'Jiří', 'Pavel', 'Lukáš', 'Jakub', 'David', 'Michal',
    'Ondřej', 'Josef', 'Filip', 'Vojtěch', 'Adam', 'Marek', 'Karel', 'Milan', 'Radek', 'Daniel']

export const femaleFirstNames = ['Jana', 'Eva', 'Lucie', 'Anna', 'Petra', 'Kateřina', 'Lenka', 'Markéta', 'Tereza',
    'Veronika', 'Martina', 'Barbora', 'Klára', 'Michaela', 'Hana', 'Alena', 'Simona', 'Monika', 'Eliška', 'Zuzana']

export const maleLastNames = ['Novák', 'Svoboda', 'Novotný', 'Dvořák', 'Černý', 'Procházka', 'Kučera', 'Veselý',
    'Horák', 'Němec', 'Marek', 'Pospíšil', 'Pokorný', 'Hájek', 'Král', 'Jelínek', 'Růžička', 'Beneš', 'Fiala',
    'Sedláček']

export const femaleLastNames = ['Nováková', 'Svobodová', 'Novotná', 'Dvořáková', 'Černá', 'Procházková', 'Kučerová',
    'Veselá', 'Horáková', 'Němcová', 'Marková', 'Pospíšilová', 'Pokorná', 'Hájková', 'Králová', 'Jelínková',
    'Růžičková', 'Benešová', 'Fialová', 'Sedláčková']

export const emailNames = ['jan', 'petr', 'martin', 'tomas', 'jiri', 'pavel', 'lukas', 'jakub', 'jana', 'eva', 'lucie',
    'anna', 'petra', 'katerina', 'lenka', 'tereza', 'novak', 'svoboda', 'dvorak', 'cerny', 'kucera', 'vesely', 'horak',
    'kral']

export const streets = ['Hlavní', 'Nádražní', 'Školní', 'Zahradní', 'Lipová', 'Polní', 'Krátká', 'Luční', 'Husova',
    'Komenského', 'Palackého', 'Masarykova', 'Smetanova', 'Tyršova', 'Jiráskova', 'Nerudova', 'Sokolská', 'Revoluční',
    'Lesní', 'Družstevní']

export const cities = ['Praha', 'Brno', 'Ostrava', 'Plzeň', 'Liberec', 'Olomouc', 'České Budějovice', 'Hradec Králové',
    'Ústí nad Labem', 'Pardubice', 'Zlín', 'Havířov', 'Kladno', 'Most', 'Opava', 'Frýdek-Místek', 'Jihlava', 'Karviná',
    'Teplice', 'Děčín']

export const knownPasswordHash = '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi'

export type SqlDialect = {
    hash: (expression: string, salt: string) => string
    hexNumber: (hash: string, start: number, length: number) => string
    pick: (index: string, values: string[]) => string
    concat: (parts: string[]) => string
    left: (expression: string, length: number) => string
    pad: (expression: string, length: number) => string
    lower: (expression: string) => string
    phoneDigits: (expression: string) => string
    hexOf: (expression: string, salt: string, length: string) => string
    charLength: (expression: string) => string
    date: (days: string) => string
    text: (value: string) => string
    int: (expression: string) => string
}

export type RuleTarget = {
    maxChars: number | null
}

const emailDomain = '@example.test'

export type RuleSourceSql = {
    hashed: string
    length: string
}

export const normalizedValue = (dialect: SqlDialect, rule: AnonymizeRule, quoted: string): string => {
    if (rule === 'email') {
        return dialect.lower(`TRIM(${quoted})`)
    }

    return rule === 'phone' ? dialect.phoneDigits(quoted) : quoted
}

export const columnSource = (dialect: SqlDialect, rule: AnonymizeRule, quoted: string): RuleSourceSql => ({
    hashed: normalizedValue(dialect, rule, quoted),
    length: dialect.charLength(quoted),
})

export const ruleExpression = (dialect: SqlDialect, rule: AnonymizeRule, target: RuleTarget, salt: string,
    source: RuleSourceSql): string => {
    const hash = dialect.hash(source.hashed, salt)
    const number = (start: number, length = 6) => dialect.hexNumber(hash, start, length)
    const mod = (start: number, size: number, length = 6) => `MOD(${number(start, length)}, ${size})`
    const pick = (start: number, values: string[]) => dialect.pick(mod(start, values.length), values)
    const digits = (start: number, count: number) => dialect.pad(mod(start, 10 ** count, 8), count)
    const female = `MOD(${number(30, 2)}, 2) = 1`
    const gendered = (male: string[], femaleValues: string[], start: number) =>
        `CASE WHEN ${female} THEN ${pick(start, femaleValues)} ELSE ${pick(start, male)} END`

    const companyIdExpression = (seven: string): string => {
        const digit = (index: number) => dialect.int(`SUBSTRING(${seven}, ${index + 1}, 1)`)
        const sum = Array.from({
            length: 7,
        }, (_, index) => `${digit(index)} * ${8 - index}`).join(' + ')

        return dialect.concat([seven, `MOD(11 - MOD(${sum}, 11), 10)`])
    }

    switch (rule) {
        case 'email': {
            const hashPart = dialect.left(hash, 16)

            if (target.maxChars !== null && target.maxChars < 40) {
                return dialect.concat([dialect.left(hash, Math.max(1, target.maxChars - emailDomain.length)),
                    dialect.text(emailDomain)])
            }

            return dialect.concat([pick(0, emailNames), dialect.text('.'), pick(6, emailNames), dialect.text('.'),
                hashPart, dialect.text(emailDomain)])
        }

        case 'phone':
            return dialect.concat([dialect.text('+420 '), pick(0, ['601', '602', '603', '604', '605', '606', '607',
                '608', '702', '704', '720', '721', '722', '723', '724', '725', '731', '732', '733', '734', '736', '737',
                '739', '773', '774', '775', '776', '777', '778', '779']), dialect.text(' '), digits(6, 3),
            dialect.text(' '), digits(14, 3)])
        case 'firstName':
            return gendered(maleFirstNames, femaleFirstNames, 0)
        case 'lastName':
            return gendered(maleLastNames, femaleLastNames, 6)
        case 'fullName':
            return dialect.concat([gendered(maleFirstNames, femaleFirstNames, 0), dialect.text(' '),
                gendered(maleLastNames, femaleLastNames, 6)])
        case 'street':
            return dialect.concat([pick(0, streets), dialect.text(' '), `1 + ${mod(6, 250)}`])
        case 'city':
            return pick(0, cities)
        case 'zip':
            return dialect.concat([`1 + ${mod(0, 7)}`, digits(6, 4)])
        case 'ip':
            return dialect.concat([dialect.text('10.'), mod(0, 256), dialect.text('.'), mod(6, 256),
                dialect.text('.'), `1 + ${mod(12, 254)}`])
        case 'birthDate':
            return dialect.date(mod(0, 18000))
        case 'password':
            return dialect.text(knownPasswordHash)
        case 'token':
            return dialect.hexOf(source.hashed, salt, source.length)
        case 'iban':
            return dialect.concat([dialect.text('CZ'), digits(0, 2), digits(4, 4), digits(10, 6), digits(16, 6),
                digits(22, 4)])
        case 'bankAccount':
            return dialect.concat([digits(0, 6), digits(8, 4), dialect.text('/'), pick(16, ['0100', '0300', '0600',
                '0800', '2010', '2700', '3030', '5500', '6100'])])
        case 'companyId':
            return companyIdExpression(digits(0, 7))
        case 'vatId':
            return dialect.concat([dialect.text('CZ'), companyIdExpression(digits(0, 7))])
        case 'clear':
            return dialect.text('')
    }
}

export const withUniqueSuffix = (dialect: SqlDialect, expression: string, salt: string, quoted: string): string =>
    dialect.concat([expression, dialect.text('-'), dialect.left(dialect.hash(quoted, `${salt}u`), 12)])

export const mappedRules = new Set<AnonymizeRule>(anonymizeRules.filter((rule) =>
    rule !== 'clear' && rule !== 'password' && rule !== 'birthDate'))

export const limitTo = (dialect: SqlDialect, expression: string, maxChars: number | null): string =>
    maxChars === null ? expression : dialect.left(expression, maxChars)

export const newSalt = (): string => randomBytes(8).toString('hex')
