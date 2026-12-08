import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'
import { parseRulesFile, resolveRules } from '../../src/anonymizeRules.js'
import { detectColumns, findSuspects, sampleKey, type ColumnSamples } from '../../src/drivers/anonymize.js'
import { mysqlCompatibility } from '../../src/drivers/mariadb/transfer.js'
import type { Column } from '../../src/drivers/types.js'

const column = (name: string, dataType = 'varchar', key = ''): Column => ({
    name,
    position: 1,
    dataType,
    columnType: dataType === 'varchar' ? 'varchar(120)' : dataType,
    nullable: true,
    defaultValue: null,
    key,
    extra: '',
    generated: false,
    collation: 'utf8mb4_unicode_ci',
    octetLength: 480,
    comment: '',
})

const tables = new Map<string, Column[]>([
    ['customers', [
        column('id', 'int', 'PRI'),
        column('email', 'varchar', 'UNI'),
        column('name'),
        column('contact'),
        column('note', 'text'),
        column('birth_date', 'date'),
        column('token_expires_at', 'datetime'),
        column('api_token'),
    ]],
    ['companies', [
        column('name'),
        column('reg'),
        column('tax_code'),
        column('account'),
        column('secret_hash'),
    ]],
])

const samples: ColumnSamples = new Map([
    [sampleKey('companies', 'reg'), ['12345679', '76543218', '11111119']],
    [sampleKey('companies', 'tax_code'), ['CZ12345679', 'CZ76543218', 'CZ11111119', 'CZ1234567890']],
    [sampleKey('companies', 'account'), ['19-2000145399/0800', '2400123456/2010', '123456789/0300']],
    [sampleKey('companies', 'secret_hash'), ['$2y$10$abc', '$argon2id$v=19$x', '$2b$12$def']],
    [sampleKey('customers', 'contact'), ['a@demo.test', '+420 601 111 222', 'b@demo.test', '777000111']],
    [sampleKey('customers', 'note'), ['Volat po 16:00', '', 'ok']],
])

const rules = (items: Array<{
    table: string
    column: string
    rule: string
}>): string[] => items.map((item) => `${item.table}.${item.column}:${item.rule}`)

describe('detecting personal columns', () => {
    it('recognises columns by name only where the name is clear', () => {
        expect(rules(detectColumns(tables))).toEqual([
            'customers.email:email',
            'customers.name:fullName',
            'customers.birth_date:birthDate',
            'customers.api_token:token',
        ])
    })

    it('recognises columns by their sampled data', () => {
        const detected = detectColumns(tables, samples)

        expect(rules(detected.filter((item) => item.source === 'data'))).toEqual([
            'companies.reg:companyId',
            'companies.tax_code:vatId',
            'companies.account:bankAccount',
            'companies.secret_hash:password',
        ])
    })

    it('does not take an eight digit number without a valid check digit for a company ID', () => {
        const detected = detectColumns(new Map([['things', [column('code')]]]), new Map([
            [sampleKey('things', 'code'), ['12345678', '87654321', '11111111']],
        ]))

        expect(detected).toEqual([])
    })

    it('flags mixed or free text columns as suspicious until they get a rule or keep', () => {
        const detected = detectColumns(tables, samples)
        const suspects = findSuspects(tables, samples, detected)

        expect(suspects.map((item) => `${item.table}.${item.column}:${item.reason}:${item.matches}`)).toEqual([
            'customers.contact:data:4',
            'customers.note:name:0',
        ])
        expect(findSuspects(tables, samples, [
            ...detected,
            {
                table: 'customers',
                column: 'contact',
            },
        ]).map((item) => item.column)).toEqual(['note'])
    })
})

describe('rules file', () => {
    it('reads rules and keep marks; the file wins over detection', () => {
        const file = parseRulesFile([
            '# comment',
            'tables:',
            '  customers:',
            '    name: keep',
            '    contact: clear',
            '    gone: email',
            '',
        ].join('\n'))
        const resolved = resolveRules(tables, samples, file)

        expect(resolved.rules.filter((item) => item.source === 'file').map((item) => item.column)).toEqual([
            'contact',
        ])
        expect(resolved.rules.some((item) => item.column === 'name')).toBe(false)
        expect(resolved.kept).toEqual([
            {
                table: 'customers',
                column: 'name',
            },
        ])
        expect(resolved.missing).toEqual([
            {
                table: 'customers',
                column: 'gone',
                rule: 'email',
            },
        ])
        expect(resolved.rules.find((item) => item.column === 'email')?.source).toBe('name')
    })

    it('refuses unknown rules, broken YAML and a file without tables', () => {
        expect(() => parseRulesFile('tables:\n  a:\n    b: shuffle\n')).toThrow('Unknown rule shuffle for a.b')
        expect(() => parseRulesFile('tables: [')).toThrow('not valid YAML')
        expect(() => parseRulesFile('columns: {}')).toThrow('needs a tables: section')
        expect(() => parseRulesFile('tables:\n  a: email\n')).toThrow('Table a in the rules file')
    })
})

describe('MySQL 8 dumps', () => {
    const convert = (input: string, collations: boolean, isolated = false) =>
        text(Readable.from([Buffer.from(input, 'latin1')]).pipe(mysqlCompatibility(collations, isolated)))

    it('drops replication statements, MySQL 8 only comments and definers', async () => {
        const output = await convert([
            'SET @@GLOBAL.GTID_PURGED=/*!80000 \'+\'*/ \'3e11:1-42\';',
            'SET @@SESSION.SQL_LOG_BIN= 0;',
            'CREATE TABLE t (a int) ENGINE=InnoDB /*!80016 DEFAULT ENCRYPTION=\'N\' */;',
            '/*!50003 CREATE*/ /*!50017 DEFINER=`app`@`%`*/ /*!50003 TRIGGER x AFTER UPDATE ON t FOR EACH ROW SET',
            '@a = 1 */;;',
            '',
        ].join('\n'), false)

        expect(output).not.toContain('GTID_PURGED')
        expect(output).not.toContain('SQL_LOG_BIN')
        expect(output).not.toContain('ENCRYPTION')
        expect(output).not.toContain('DEFINER')
        expect(output).toContain('TRIGGER x AFTER UPDATE')
    })

    it('maps 0900 collations only when the server does not know them', async () => {
        const sql = 'CREATE TABLE t (a varchar(9) COLLATE utf8mb4_0900_ai_ci, b char(2) COLLATE utf8mb4_0900_bin)'
            + ' DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_cs_0900_as_cs;\n'

        expect(await convert(sql, true)).toBe('CREATE TABLE t (a varchar(9) COLLATE utf8mb4_unicode_520_ci, b char(2)'
            + ' COLLATE utf8mb4_bin) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;\n')
        expect(await convert(sql, false)).toBe(sql)
    })

    it('keeps an isolated import inside its own database', async () => {
        const sql = [
            'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;',
            'USE `shop`;',
            'CREATE TABLE t (a int);',
            '',
        ].join('\n')

        expect(await convert(sql, false, true)).toBe('\n\nCREATE TABLE t (a int);\n')
        expect(await convert(sql, false)).toContain('USE `shop`;')
    })
})
