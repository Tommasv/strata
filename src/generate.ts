import { randomUUID } from 'node:crypto'
import type { Engine } from './drivers/engine.js'
import { InvalidRequestError } from './drivers/errors.js'
import type { Column, ForeignKey, TableStructure } from './drivers/types.js'

export type ColumnPlan = {
    column: string
    generator: string
}

export type SkippedColumn = {
    column: string
    reason: string
}

export type GeneratedRows = {
    columns: string[]
    plan: ColumnPlan[]
    skipped: SkippedColumn[]
    rows: unknown[][]
    ignoreDuplicates: boolean
}

type Context = {
    index: number
    first: string
    last: string
}

type Generator = {
    label: string
    next: (context: Context) => unknown
}

export const maxGeneratedRows = 10000

const firstNames = ['Jan', 'Petr', 'Lucie', 'Tereza', 'Martin', 'Eva', 'Tomáš', 'Jana', 'Pavel', 'Klára', 'Jakub',
    'Anna', 'Ondřej', 'Veronika', 'David', 'Barbora']
const lastNames = ['Novák', 'Svoboda', 'Dvořák', 'Černý', 'Procházka', 'Kučera', 'Veselý', 'Horák', 'Němec',
    'Marek', 'Pokorný', 'Král']
const cities = ['Praha', 'Brno', 'Ostrava', 'Plzeň', 'Olomouc', 'Liberec', 'Hradec Králové', 'České Budějovice',
    'Pardubice', 'Zlín']
const streets = ['Hlavní', 'Nádražní', 'Školní', 'Lipová', 'Krátká', 'Polní', 'Zahradní', 'Husova', 'Komenského',
    'Masarykova']
const words = ['lorem', 'ipsum', 'dolor', 'sit', 'amet', 'consectetur', 'adipiscing', 'elit', 'sed', 'do',
    'eiusmod', 'tempor', 'incididunt', 'labore', 'dolore', 'magna', 'aliqua', 'veniam', 'nostrud', 'ullamco']
const countries = ['CZ', 'SK', 'DE', 'AT', 'PL']
const currencies = ['CZK', 'EUR', 'USD']
const statuses = ['new', 'active', 'pending', 'done', 'cancelled']
const passwordHash = '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi'

const integerRanges: Record<string, [number, number]> = {
    tinyint: [0, 127],
    smallint: [1, 1000],
    mediumint: [1, 100000],
    int: [1, 100000],
    integer: [1, 100000],
    bigint: [1, 1000000],
}

const random = (min: number, max: number): number => Math.floor(Math.random() * (max - min + 1)) + min

const pick = <T>(items: readonly T[]): T => items[random(0, items.length - 1)]

const ascii = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

const pad = (value: number, length = 2): string => String(value).padStart(length, '0')

const digits = (count: number): string => Array.from({
    length: count,
}, () => random(0, 9)).join('')

const randomDate = (fromYear: number, toYear: number): Date => {
    const from = Date.UTC(fromYear, 0, 1)
    const to = Math.min(Date.UTC(toYear, 11, 31), Date.now())

    return new Date(from + Math.random() * (to - from))
}

const dateText = (date: Date): string => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-`
    + pad(date.getUTCDate())

const timeText = (date: Date): string => `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:`
    + pad(date.getUTCSeconds())

const sentence = (count: number): string => {
    const text = Array.from({
        length: count,
    }, () => pick(words)).join(' ')

    return `${text[0].toUpperCase()}${text.slice(1)}`
}

const maxLength = (column: Column): number | null => {
    const match = /\((\d+)\)/.exec(column.columnType)

    if (match !== null && ['char', 'varchar', 'binary', 'varbinary'].includes(column.dataType)) {
        return Number(match[1])
    }

    return {
        tinytext: 255,
        text: 2000,
        mediumtext: 2000,
        longtext: 2000,
    }[column.dataType] ?? null
}

const fit = (value: string, column: Column): string => {
    const length = maxLength(column)

    return length === null ? value : value.slice(0, length)
}

const enumValues = (column: Column): string[] => {
    const match = /^(enum|set)\((.*)\)$/i.exec(column.columnType)

    if (match === null) {
        return []
    }

    return [...match[2].matchAll(/'((?:[^']|'')*)'/g)].map((item) => item[1].replaceAll('\'\'', '\''))
}

const textGenerator = (column: Column, table: string): Generator => {
    const name = column.name.toLowerCase()
    const length = maxLength(column) ?? 255
    const named: Array<[RegExp, string, (context: Context) => string]> = [
        [/e-?mail/, 'e-mail', (context) => `${ascii(context.first)}.${ascii(context.last)}${context.index}`
            + '@example.test'],
        [/phone|^tel$|telefon|mobil|_tel$/, 'phone number', () => `+420 ${random(600, 799)} ${digits(3)} ${digits(3)}`],
        [/^(password|passwd|pass|password_hash|heslo)$/, 'hash of "password"', () => passwordHash],
        [/^(first_?name|given_?name|jmeno)$/, 'first name', (context) => context.first],
        [/^(last_?name|surname|family_?name|prijmeni)$/, 'last name', (context) => context.last],
        [/street|^address|ulice|adresa/, 'street', () => `${pick(streets)} ${random(1, 120)}`],
        [/^(city|town|mesto|obec)$|_city$/, 'city', () => pick(cities)],
        [/zip|post_?code|^psc$|_psc$/, 'postcode', () => `${random(100, 799)} ${digits(2)}`],
        [/(^|_)ip(_?address)?$|remote_?addr/, 'IP address', () => `192.0.2.${random(1, 254)}`],
        [/iban|account_?number|bank_?account|cislo_?uctu/, 'bank account', () => `CZ${digits(2)}${digits(20)}`],
        [/country/, 'country code', () => length >= 2 && length < 4 ? pick(countries) : pick(['Česko', 'Slovensko'])],
        [/currency/, 'currency', () => pick(currencies)],
        [/url|link|website|web$/, 'URL', (context) => `https://example.test/${pick(words)}/${context.index}`],
        [/slug/, 'slug', (context) => `${pick(words)}-${pick(words)}-${context.index}`],
        [/colou?r/, 'colour', () => `#${random(0, 0xffffff).toString(16).padStart(6, '0')}`],
        [/uuid|guid/, 'UUID', () => randomUUID()],
        [/^(status|state|type|kind)$/, 'status', () => pick(statuses)],
        [/code|sku|reference|number|token/, 'code', (context) => `${pick(words).slice(0, 3).toUpperCase()}-`
            + `${pad(context.index, 6)}`],
        [/(^|_)name$|^title$|label|nazev/, /user|customer|person|contact|client|member|employee|zakaznik|uzivatel/
            .test(table) ? 'full name' : 'title', (context) => /user|customer|person|contact|client|member|employee/
            .test(table) ? `${context.first} ${context.last}` : sentence(random(2, 4))],
        [/desc|note|text|content|body|comment|message|perex|popis|poznamka/, 'sentences', () =>
            `${sentence(random(6, 14))}.`],
    ]
    const match = named.find(([pattern]) => pattern.test(name))

    if (match !== undefined) {
        return {
            label: match[1],
            next: (context) => fit(match[2](context), column),
        }
    }

    return {
        label: length <= 3 ? `${length} letters` : `words, up to ${Math.min(length, 2000)} characters`,
        next: () => length <= 3
            ? Array.from({
                length,
            }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[random(0, 25)]).join('')
            : fit(sentence(random(2, Math.max(2, Math.min(12, Math.floor(length / 7))))), column),
    }
}

const columnGenerator = (column: Column, table: string): Generator | null => {
    const type = column.dataType
    const unsigned = /unsigned/i.test(column.columnType)

    if (type === 'boolean' || /^tinyint\(1\)/i.test(column.columnType)) {
        return {
            label: 'true or false',
            next: () => type === 'boolean' ? Math.random() < 0.5 : random(0, 1),
        }
    }

    if (type in integerRanges) {
        const [min, max] = integerRanges[type]

        return {
            label: `integer ${min}–${max}`,
            next: () => random(unsigned ? Math.max(min, 0) : min, max),
        }
    }

    if (type === 'decimal' || type === 'numeric') {
        const match = /\((\d+)\s*,\s*(\d+)\)/.exec(column.columnType)
        const precision = match === null ? 10 : Number(match[1])
        const scale = match === null ? 2 : Number(match[2])
        const max = Math.min(10 ** (precision - scale) - 1, 10000)

        return {
            label: `number up to ${max}`,
            next: () => (Math.random() * max).toFixed(scale),
        }
    }

    if (type === 'float' || type === 'double' || type === 'real') {
        return {
            label: 'number up to 1000',
            next: () => Number((Math.random() * 1000).toFixed(2)),
        }
    }

    if (type === 'date') {
        const birth = /birth|narozen/i.test(column.name)

        return {
            label: birth ? 'birth date' : 'date in the last two years',
            next: () => dateText(birth ? randomDate(1950, 2005) : randomDate(new Date().getFullYear() - 2, 2100)),
        }
    }

    if (type === 'datetime' || type === 'timestamp') {
        return {
            label: 'time in the last two years',
            next: () => {
                const date = randomDate(new Date().getFullYear() - 2, 2100)

                return `${dateText(date)} ${timeText(date)}`
            },
        }
    }

    if (type === 'time') {
        return {
            label: 'time of day',
            next: () => timeText(new Date(random(0, 86399) * 1000)),
        }
    }

    if (type === 'year') {
        return {
            label: 'year',
            next: () => random(2000, new Date().getFullYear()),
        }
    }

    if (type === 'enum' || type === 'set') {
        const values = enumValues(column)

        return values.length === 0
            ? null
            : {
                label: `one of ${values.slice(0, 4).join(', ')}${values.length > 4 ? ', …' : ''}`,
                next: () => pick(values),
            }
    }

    if (type === 'json') {
        return {
            label: 'small JSON object',
            next: () => JSON.stringify({
                [pick(words)]: pick(words),
                count: random(1, 100),
            }),
        }
    }

    if (type === 'uuid') {
        return {
            label: 'UUID',
            next: () => randomUUID(),
        }
    }

    if (['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'].includes(type)) {
        return textGenerator(column, table.toLowerCase())
    }

    return null
}

const isAutomatic = (column: Column): boolean => column.generated || /auto_increment|identity/i.test(column.extra)
    || (column.defaultValue?.startsWith('nextval(') ?? false)

const uniqueSets = (structure: TableStructure): string[][] => [
    structure.primaryKey,
    ...structure.indexes.filter((index) => index.unique).map((index) => index.columns),
].filter((columns) => columns.length > 0)

const sampleReferences = async (
    engine: Engine,
    database: string,
    key: ForeignKey,
    timeoutSeconds: number,
): Promise<unknown[][]> => {
    const target = await engine.describeTable(database, key.referencedTable)
    const page = await engine.readRows(database, target, {
        filters: [],
        sort: null,
        direction: 'asc',
        limit: 1000,
        offset: 0,
        after: null,
    }, timeoutSeconds)

    return page.rows.map((row) => key.referencedColumns.map((column) => row[column]))
}

const highestValue = async (
    engine: Engine,
    database: string,
    structure: TableStructure,
    column: string,
    timeoutSeconds: number,
): Promise<number> => {
    const page = await engine.readRows(database, structure, {
        filters: [],
        sort: column,
        direction: 'desc',
        limit: 1,
        offset: 0,
        after: null,
    }, timeoutSeconds)

    return Number(page.rows[0]?.[column] ?? 0) || 0
}

export const generateRows = async (
    engine: Engine,
    database: string,
    structure: TableStructure,
    count: number,
    timeoutSeconds: number,
): Promise<GeneratedRows> => {
    if (structure.table.type !== 'table') {
        throw new InvalidRequestError('Rows can only be generated for tables')
    }

    if (! Number.isInteger(count) || count < 1 || count > maxGeneratedRows) {
        throw new InvalidRequestError(`Generate between 1 and ${maxGeneratedRows} rows at once`)
    }

    const table = structure.table.name
    const keys = structure.foreignKeys.filter((key) => ! key.inferred && key.referencedDatabase === database)
    const keyOf = new Map(keys.flatMap((key) => key.columns.map((column) => [column, key])))
    const unique = uniqueSets(structure)
    const singleUnique = new Set(unique.filter((columns) => columns.length === 1).map((columns) => columns[0]))
    const plan: ColumnPlan[] = []
    const skipped: SkippedColumn[] = []
    const columns: string[] = []
    const producers: Array<(context: Context) => unknown> = []
    const referenceSamples = new Map<ForeignKey, unknown[][]>()

    for (const key of keys) {
        const samples = await sampleReferences(engine, database, key, timeoutSeconds)
        const nullable = key.columns.every((column) => structure.columns.find((item) => item.name === column)
            ?.nullable === true)

        if (samples.length === 0 && ! nullable) {
            throw new InvalidRequestError(`${key.referencedTable} has no rows to reference from `
                + `${key.columns.join(', ')}; generate rows there first`)
        }

        if (key.columns.some((column) => singleUnique.has(column)) && samples.length < count) {
            throw new InvalidRequestError(`${key.columns.join(', ')} must be unique, but ${key.referencedTable} has `
                + `only ${samples.length} rows to reference`)
        }

        referenceSamples.set(key, [...samples].sort(() => Math.random() - 0.5))
    }

    for (const column of structure.columns) {
        if (isAutomatic(column)) {
            skipped.push({
                column: column.name,
                reason: column.generated ? 'generated by the database' : 'filled by auto increment',
            })

            continue
        }

        const key = keyOf.get(column.name)

        if (key !== undefined) {
            const samples = referenceSamples.get(key) ?? []
            const position = key.columns.indexOf(column.name)
            const uniqueKey = key.columns.some((item) => singleUnique.has(item))
            columns.push(column.name)
            plan.push({
                column: column.name,
                generator: `existing ${key.referencedTable}.${key.referencedColumns[position]}`,
            })
            producers.push((context) => samples.length === 0
                ? null
                : samples[uniqueKey ? context.index % samples.length : random(0, samples.length - 1)][position])

            continue
        }

        const generator = columnGenerator(column, table)

        if (generator === null) {
            if (column.nullable || column.defaultValue !== null) {
                skipped.push({
                    column: column.name,
                    reason: column.nullable ? 'left NULL (type not supported)' : 'left at its default',
                })

                continue
            }

            throw new InvalidRequestError(`Cannot generate values of type ${column.columnType} for ${column.name}`)
        }

        if (singleUnique.has(column.name) && column.dataType in integerRanges) {
            const start = await highestValue(engine, database, structure, column.name, timeoutSeconds)
            columns.push(column.name)
            plan.push({
                column: column.name,
                generator: `unique integers from ${start + 1}`,
            })
            producers.push((context) => start + 1 + context.index)

            continue
        }

        const isUnique = singleUnique.has(column.name)
        const suffix = `${Date.now().toString(36)}`
        columns.push(column.name)
        plan.push({
            column: column.name,
            generator: `${generator.label}${isUnique ? ' (unique)' : ''}`,
        })
        producers.push((context) => {
            if (! isUnique && column.nullable && Math.random() < 0.1) {
                return null
            }

            const value = generator.next(context)

            if (! isUnique || typeof value !== 'string') {
                return value
            }

            const tail = `-${suffix}${context.index}`
            const at = value.indexOf('@')
            const [head, domain] = at === -1 ? [value, ''] : [value.slice(0, at), value.slice(at)]
            const length = maxLength(column)
            const room = length === null ? head.length : Math.max(0, length - tail.length - domain.length)

            return `${head.slice(0, room)}${tail}${domain}`
        })
    }

    if (columns.length === 0) {
        throw new InvalidRequestError('Every column is filled by the database; there is nothing to generate')
    }

    const rows = Array.from({
        length: count,
    }, (_, index) => {
        const context: Context = {
            index: index + 1,
            first: pick(firstNames),
            last: pick(lastNames),
        }

        return producers.map((producer) => producer(context))
    })

    return {
        columns,
        plan,
        skipped,
        rows,
        ignoreDuplicates: unique.some((set) => set.length > 1),
    }
}
