import type { PoolConnection } from 'mysql2/promise'
import { qualified, quoteIdentifier } from '../../sql.js'
import { textTypes, type AnonymizeRule, type ColumnRule } from '../anonymize.js'
import type { Column } from '../types.js'

export { anonymizeRules, detectColumns, newSalt } from '../anonymize.js'
export type { AnonymizeRule, ColumnRule, DetectedColumn } from '../anonymize.js'

const knownPasswordHash = '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi'

const firstNames = '\'Jan\', \'Petr\', \'Eva\', \'Jana\', \'Tomáš\', \'Lucie\', \'Martin\', \'Anna\''

export const anonymizeExpression = (rule: AnonymizeRule, column: string, salt: string): string => {
    const name = quoteIdentifier(column)
    const hash = `MD5(CONCAT('${salt}', ${name}))`
    const number = (length: number) => `CONV(LEFT(${hash}, ${length}), 16, 10)`

    switch (rule) {
        case 'email':
            return `CONCAT(LEFT(${hash}, 12), '@example.test')`
        case 'phone':
            return `CONCAT('+420 ', LPAD(${number(8)} MOD 1000000000, 9, '0'))`
        case 'firstName':
            return `ELT(1 + ${number(4)} MOD 8, ${firstNames})`
        case 'lastName':
            return `CONCAT('Tester-', LEFT(${hash}, 5))`
        case 'fullName':
            return `CONCAT(ELT(1 + ${number(4)} MOD 8, ${firstNames}), ' Tester-', LEFT(${hash}, 5))`
        case 'street':
            return `CONCAT('Testovací ', 1 + ${number(3)} MOD 200)`
        case 'city':
            return '\'Testov\''
        case 'zip':
            return '\'00000\''
        case 'ip':
            return '\'127.0.0.1\''
        case 'birthDate':
            return `DATE('1970-01-01') + INTERVAL ${number(4)} MOD 18000 DAY`
        case 'password':
            return `'${knownPasswordHash}'`
        case 'iban':
            return `CONCAT('CZ00', LPAD(${number(10)}, 20, '0'))`
        case 'clear':
            return '\'\''
    }
}

const bytesPerChar = (column: Column): number => {
    if (column.collation?.startsWith('utf8mb4') === true) {
        return 4
    }

    return column.collation?.startsWith('utf8') === true ? 3 : 1
}

export const applyRules = async (
    connection: PoolConnection,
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

    let done = 0

    for (const [table, tableRules] of byTable) {
        progress(table, done, byTable.size)
        const assignments = tableRules.map((rule) => {
            const column = (columns.get(table) ?? []).find((item) => item.name === rule.column)

            if (column === undefined) {
                throw new Error(`Unknown column ${table}.${rule.column}`)
            }

            const name = quoteIdentifier(rule.column)
            const expression = anonymizeExpression(rule.rule, rule.column, salt)
            const limited = column.octetLength !== null && textTypes.has(column.dataType)
                ? `LEFT(${expression}, ${Math.max(1, Math.floor(column.octetLength / bytesPerChar(column)))})`
                : expression
            const keep = textTypes.has(column.dataType) ? `${name} IS NULL OR ${name} = ''` : `${name} IS NULL`

            return `${name} = IF(${keep}, ${name}, ${limited})`
        })
        await connection.query(`UPDATE ${qualified(database, table)} SET ${assignments.join(', ')}`)
        done++
    }
}
