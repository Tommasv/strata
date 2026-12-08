import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeMigration, type AnalyzeOptions, type IndexUse } from '../../src/migrationCheck/analyze.js'
import { createdTable, type TableModel } from '../../src/migrationCheck/model.js'
import { ruleIds } from '../../src/migrationCheck/rules.js'
import { parseTarget, targetFromServer, type ServerTarget } from '../../src/migrationCheck/target.js'
import { statementsOf } from '../../src/migrationCheck/tokens.js'
import { probeCases, template } from '../bench/ddl-cases.js'

type ProbeResult = {
    server: string
    rows: number
    tableBytes: number
    cases: Array<{
        id: string
        algorithm: 'INSTANT' | 'NOCOPY' | 'INPLACE' | 'COPY' | null
        lock: 'NONE' | 'SHARED' | 'EXCLUSIVE' | 'DEFAULT' | null
        rebuilt: boolean | null
    }>
}

const probeDir = join(import.meta.dirname, '../../docs/ddl-probe')

const sampleTable = (rows: number, bytes: number): TableModel => ({
    ...createdTable('t', template.replace('tpl', 't')),
    createdHere: false,
    rows,
    sizeBytes: bytes,
})

const options = (
    target: ServerTarget,
    tables: Record<string, TableModel>,
    indexUse: IndexUse | null = null,
): AnalyzeOptions => ({
    target,
    source: 'given',
    database: null,
    lookup: async (name) => tables[name] === undefined ? null : structuredClone(tables[name]),
    indexUse: async () => indexUse,
})

const analyze = (sql: string, target: ServerTarget, tables: Record<string, TableModel> = {}) =>
    analyzeMigration(statementsOf(sql, null), options(target, tables))

describe('server behaviour measured by test/bench/ddl-probe.ts', () => {
    const files = readdirSync(probeDir).filter((file) => file.endsWith('.json'))

    it('has measurements', () => {
        expect(files.length).toBeGreaterThan(0)
    })

    for (const file of files) {
        const probe = JSON.parse(readFileSync(join(probeDir, file), 'utf8')) as ProbeResult
        const target = targetFromServer(probe.server)

        for (const measured of probe.cases.filter((item) => item.algorithm !== null)) {
            it(`${target.label}: ${measured.id}`, async () => {
                const probeCase = probeCases.find((item) => item.id === measured.id)
                expect(probeCase).toBeDefined()
                const sql = [
                    ...probeCase?.session ?? [],
                    ...probeCase?.setup ?? [],
                    `ALTER TABLE t ${probeCase?.alter}`,
                ].join(';\n')
                const report = await analyze(sql, target, {
                    t: sampleTable(probe.rows, probe.tableBytes),
                })
                const statement = report.statements.at(-1)
                const algorithm = measured.algorithm === 'NOCOPY' ? 'inplace' : measured.algorithm?.toLowerCase()

                expect({
                    algorithm: statement?.algorithm,
                    lock: statement?.lock,
                }).toEqual({
                    algorithm,
                    lock: measured.algorithm === 'INSTANT' && (measured.lock === null || measured.lock === 'DEFAULT')
                        ? 'none'
                        : measured.lock?.toLowerCase(),
                })

                if (measured.rebuilt !== null && measured.algorithm !== 'COPY') {
                    expect(statement?.operations.some((operation) => operation.rebuild)).toBe(measured.rebuilt)
                }
            })
        }
    }
})

type Example = {
    rule: string
    bad: string
    good: string
    server: string
}

const docsExamples = (): Example[] => {
    const text = readFileSync(join(import.meta.dirname, '../../docs/migration-rules.md'), 'utf8')

    return text.split(/^## /m).slice(1).filter((section) => section.includes('**Bad**')).map((section) => {
        const rule = /`([a-z-]+)`/.exec(section.split('\n')[0])?.[1] ?? ''
        const block = (label: string): string => {
            const at = section.indexOf(`**${label}**`)

            return /```sql\n([\s\S]*?)```/.exec(section.slice(at))?.[1] ?? ''
        }

        return {
            rule,
            bad: block('Bad'),
            good: block('Good'),
            server: /Server: `([^`]+)`/.exec(section)?.[1] ?? 'mariadb:10.11',
        }
    })
}

describe('docs/migration-rules.md', () => {
    const examples = docsExamples()

    it('documents every rule with a bad and a good example', () => {
        expect(examples.map((example) => example.rule).sort()).toEqual([...ruleIds].sort())
    })

    for (const example of examples) {
        const tables = {
            orders: {
                ...createdTable('orders', `CREATE TABLE orders (
                    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    customer_id INT UNSIGNED NOT NULL,
                    status ENUM('new', 'paid', 'shipped') NOT NULL DEFAULT 'new',
                    note VARCHAR(50) NULL,
                    total DECIMAL(10,2) NOT NULL,
                    email VARCHAR(100) NULL,
                    created_at DATETIME NOT NULL,
                    KEY idx_customer (customer_id),
                    KEY idx_created (created_at)
                ) DEFAULT CHARSET=utf8mb4`),
                createdHere: false,
                rows: 20_000_000,
                sizeBytes: 6 * 1024 ** 3,
            },
            customers: {
                ...createdTable('customers', `CREATE TABLE customers (
                    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    email VARCHAR(100) NOT NULL,
                    name VARCHAR(100) NOT NULL,
                    phone VARCHAR(20) NULL,
                    KEY idx_email (email)
                ) DEFAULT CHARSET=utf8mb4`),
                createdHere: false,
                rows: 200_000,
                sizeBytes: 80 * 1024 ** 2,
            },
        }
        const used: IndexUse = {
            reads: 120000,
            queries: ['SELECT * FROM orders WHERE created_at > ?'],
            source: 'performance_schema',
        }

        it(`${example.rule}: the bad example triggers it`, async () => {
            const report = await analyzeMigration(statementsOf(example.bad, null), options(parseTarget(example.server),
                tables, used))
            const rules = report.statements.flatMap((statement) => statement.findings.map((item) => item.rule))

            expect(rules).toContain(example.rule)
        })

        it(`${example.rule}: the good example does not`, async () => {
            const report = await analyzeMigration(statementsOf(example.good, null), options(parseTarget(example.server),
                tables, null))
            const rules = report.statements.flatMap((statement) => statement.findings
                .filter((item) => item.severity !== 'info').map((item) => item.rule))

            expect(rules).not.toContain(example.rule)
        })
    }
})

describe('migration analysis', () => {
    const mariadb = parseTarget('mariadb:10.11')
    const tables = {
        t: sampleTable(400000, 40 * 1024 ** 2),
    }

    it('parses server names', () => {
        expect(parseTarget('mysql:8.4')).toMatchObject({
            flavor: 'mysql',
            version: [8, 4, 999],
            label: 'MySQL 8.4',
        })
        expect(parseTarget('mysql:8.0.11').version).toEqual([8, 0, 11])
        expect(targetFromServer('10.6.18-MariaDB-ubu2004')).toMatchObject({
            flavor: 'mariadb',
            version: [10, 6, 18],
        })
        expect(() => parseTarget('postgres:17')).toThrow()
    })

    it('reads a column added earlier in the same migration', async () => {
        const report = await analyze(`ALTER TABLE t ADD COLUMN x VARCHAR(40) NULL;
            ALTER TABLE t MODIFY x VARCHAR(50) NULL`, mariadb, tables)

        expect(report.statements[1].operations.map((operation) => operation.kind))
            .toEqual(['varchar-extend-same-bytes'])
    })

    it('treats tables created by the migration as empty', async () => {
        const report = await analyze(`CREATE TABLE fresh (id INT NOT NULL PRIMARY KEY, a INT NOT NULL);
            ALTER TABLE fresh MODIFY a BIGINT NOT NULL, ADD COLUMN b INT NOT NULL`, mariadb)

        expect(report.statements[1].effect).toBe('blocking')
        expect(report.statements[1].findings).toEqual([])
    })

    it('knows the columns but not the size of a table created by an earlier file', async () => {
        const report = await analyzeMigration([
            ...statementsOf('CREATE TABLE old (id INT NOT NULL PRIMARY KEY, a INT NOT NULL)', '001.sql'),
            ...statementsOf('ALTER TABLE old MODIFY a BIGINT NOT NULL', '002.sql'),
        ], options(mariadb, {}))

        expect(report.statements[1].effect).toBe('blocking')
        expect(report.statements[1].findings.map((item) => [item.rule, item.severity])).toEqual([['blocking-copy',
            'warning']])
    })

    it('keeps the real table when an old CREATE TABLE is checked again', async () => {
        const report = await analyze(`CREATE TABLE IF NOT EXISTS t (id INT NOT NULL PRIMARY KEY);
            ALTER TABLE t MODIFY a BIGINT NOT NULL`, mariadb, tables)

        expect(report.statements[1].findings[0].rule).toBe('blocking-copy')
    })

    it('estimates the time from the table size', async () => {
        const report = await analyze('ALTER TABLE t MODIFY a BIGINT NOT NULL', mariadb, {
            t: sampleTable(10_000_000, 4 * 1024 ** 3),
        })
        const [blocking] = report.statements[0].findings

        expect(blocking.rule).toBe('blocking-copy')
        expect(blocking.severity).toBe('error')
        expect(report.statements[0].estimateSeconds).toBeGreaterThan(60)
    })

    it('warns without the table size', async () => {
        const report = await analyze('ALTER TABLE unknown_table ADD INDEX idx (a), MODIFY a BIGINT', mariadb)

        expect(report.statements[0].findings.map((item) => [item.rule, item.severity])).toContainEqual(['unrecognized',
            'warning'])
    })

    it('splits instant changes from a copy', async () => {
        const report = await analyze('ALTER TABLE t ADD COLUMN x INT NULL, MODIFY a BIGINT NOT NULL', mariadb, tables)
        const [blocking] = report.statements[0].findings

        expect(blocking.safer).toContain('ALTER TABLE `t` ADD COLUMN x INT NULL, ALGORITHM=INSTANT;')
        expect(blocking.safer).toContain('ALTER TABLE `t` MODIFY a BIGINT NOT NULL;')
    })

    it('follows CREATE INDEX, DROP INDEX and foreign_key_checks', async () => {
        const report = await analyze(`CREATE UNIQUE INDEX uq_h ON t (h) ALGORITHM=INSTANT;
            DROP INDEX idx_b ON t;
            SET foreign_key_checks = 0;
            ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (g) REFERENCES parent (id);
            SET foreign_key_checks = 1`, mariadb, tables)

        expect(report.statements[0].findings.map((item) => item.rule)).toEqual(['refused-hint', 'unique-index'])
        expect(report.statements[1].operations[0].kind).toBe('drop-index')
        expect(report.statements[3].operations[0].kind).toBe('add-foreign-key-unchecked')
    })

    it('knows MySQL', async () => {
        const report = await analyze('ALTER TABLE t ADD COLUMN x INT NULL AFTER a', parseTarget('mysql:8.0.20'), tables)

        expect(report.statements[0].effect).toBe('rebuild')
    })

    it('reads executable comments and keeps line numbers', () => {
        const statements = statementsOf('-- first\nSELECT 1;\n\n/* two */\nALTER TABLE t ADD INDEX i (a) '
            + '/*!50600 , ALGORITHM=INPLACE */;', 'm.sql')

        expect(statements.map((statement) => statement.line)).toEqual([2, 5])
    })
})
