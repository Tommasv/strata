import { textTypes, type AnonymizeRule, type ColumnRule } from '../anonymize.js'
import type { Column } from '../types.js'
import { inTransaction, withConnection, type PgClient } from './client.js'
import { resolveTable } from './introspect.js'
import { qualify, quote } from './sql.js'

const knownPasswordHash = '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi'

const firstNames = 'ARRAY[\'Jan\', \'Petr\', \'Eva\', \'Jana\', \'Tomáš\', \'Lucie\', \'Martin\', \'Anna\']'

export const anonymizeExpression = (rule: AnonymizeRule, column: string, salt: string): string => {
    const hash = `md5('${salt}' || ${quote(column)}::text)`
    const number = (length: number) => `('x' || lpad(left(${hash}, ${length}), 8, '0'))::bit(32)::int`

    switch (rule) {
        case 'email':
            return `left(${hash}, 12) || '@example.test'`
        case 'phone':
            return `'+420 ' || lpad((${number(7)} % 1000000000)::text, 9, '0')`
        case 'firstName':
            return `(${firstNames})[1 + ${number(4)} % 8]`
        case 'lastName':
            return `'Tester-' || left(${hash}, 5)`
        case 'fullName':
            return `(${firstNames})[1 + ${number(4)} % 8] || ' Tester-' || left(${hash}, 5)`
        case 'street':
            return `'Testovací ' || (1 + ${number(3)} % 200)`
        case 'city':
            return '\'Testov\''
        case 'zip':
            return '\'00000\''
        case 'ip':
            return '\'127.0.0.1\''
        case 'birthDate':
            return `DATE '1970-01-01' + ${number(4)} % 18000`
        case 'password':
            return `'${knownPasswordHash}'`
        case 'iban':
            return `'CZ00' || lpad(${number(7)}::text, 20, '0')`
        case 'clear':
            return '\'\''
    }
}

const maxLength = (column: Column): number | null => {
    const match = /^(?:character varying|character|varchar|char|bpchar)\((\d+)\)$/.exec(column.columnType)

    return match === null ? null : Number(match[1])
}

export const assignment = (column: Column, rule: AnonymizeRule, salt: string): string => {
    const name = quote(column.name)
    const text = textTypes.has(column.dataType)
    const length = maxLength(column)
    const expression = anonymizeExpression(rule, column.name, salt)
    const limited = length === null ? `(${expression})` : `left(${expression}, ${length})`
    const keep = text ? `${name} IS NULL OR ${name} = ''` : `${name} IS NULL`

    return `${name} = CASE WHEN ${keep} THEN ${name} ELSE ${limited}::${column.columnType} END`
}

export const applyRules = async (
    client: PgClient,
    database: string,
    rules: ColumnRule[],
    columns: Map<string, Column[]>,
    salt: string,
    progress: (table: string, done: number, total: number) => void,
): Promise<void> => {
    const byTable = new Map<string, ColumnRule[]>()

    for (const rule of rules) {
        byTable.set(rule.table, [...byTable.get(rule.table) ?? [], rule])
    }

    const statements: Array<{
        table: string
        sql: string
    }> = []

    for (const [table, tableRules] of byTable) {
        const name = await resolveTable(client, database, table)
        const assignments = tableRules.map((rule) => {
            const column = (columns.get(table) ?? []).find((item) => item.name === rule.column)

            if (column === undefined || column.generated) {
                throw new Error(`Unknown column ${table}.${rule.column}`)
            }

            return assignment(column, rule.rule, salt)
        })
        statements.push({
            table,
            sql: `UPDATE ${qualify(name)} SET ${assignments.join(', ')}`,
        })
    }

    try {
        await withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
            for (const [index, statement] of statements.entries()) {
                progress(statement.table, index, statements.length)
                await connection.query(statement.sql)
            }
        }))
    } finally {
        await client.release(database)
    }
}
