import { describe, expect, it } from 'vitest'
import { isReadStatement, quoteIdentifier, splitStatements } from '../../src/sql.js'
import { planStatement } from '../../src/drivers/mariadb/query.js'

describe('splitStatements', () => {
    it('splits on semicolons outside strings, identifiers and comments', () => {
        expect(splitStatements(`
            SELECT 'a;b', "c;d", \`e;f\`; -- comment; here
            /* block; comment */ SELECT 2;
            # hash; comment
            SELECT 'it''s; fine', 'back\\'slash;'
        `)).toEqual([
            'SELECT \'a;b\', "c;d", `e;f`',
            '-- comment; here\n            /* block; comment */ SELECT 2',
            '# hash; comment\n            SELECT \'it\'\'s; fine\', \'back\\\'slash;\'',
        ])
    })

    it('drops empty statements', () => {
        expect(splitStatements(';; -- nothing\n;')).toEqual([])
    })
})

describe('isReadStatement', () => {
    it.each([
        ['SELECT * FROM t', true],
        ['  (SELECT 1)', true],
        ['-- note\nSHOW TABLES', true],
        ['EXPLAIN SELECT 1', true],
        ['ANALYZE SELECT 1', true],
        ['ANALYZE TABLE t', false],
        ['WITH x AS (SELECT 1) SELECT * FROM x', true],
        ['WITH x AS (SELECT 1) DELETE FROM t', false],
        ['SELECT * FROM t INTO OUTFILE \'/tmp/x\'', false],
        ['SELECT * FROM t FOR UPDATE', false],
        ['UPDATE t SET a = 1', false],
        ['DROP TABLE t', false],
    ])('%s → %s', (sql, expected) => {
        expect(isReadStatement(sql)).toBe(expected)
    })
})

describe('planStatement', () => {
    it('finds the databases a write touches', () => {
        expect(planStatement('UPDATE other.t SET a = 1 WHERE id = 1', 'app').databases).toEqual(['other'])
        expect(planStatement('INSERT INTO t SELECT * FROM other.x', 'app').databases).toEqual(['app'])
        expect(planStatement('DROP DATABASE `prod`', 'app')).toMatchObject({
            databases: ['prod'],
            risk: 'dangerous',
        })
    })

    it('treats unbounded updates and deletes as dangerous', () => {
        expect(planStatement('DELETE FROM t', 'app').risk).toBe('dangerous')
        expect(planStatement('UPDATE t SET status = 1', 'app').risk).toBe('dangerous')
        expect(planStatement('UPDATE t SET status = 1 WHERE id = 2', 'app').risk).toBe('write')
        expect(planStatement('TRUNCATE TABLE t', 'app').risk).toBe('dangerous')
    })

    it('blocks server administration', () => {
        expect(() => planStatement('SET GLOBAL max_connections = 1', 'app')).toThrow()
        expect(() => planStatement('CREATE USER x', 'app')).toThrow()
        expect(() => planStatement('USE other', 'app')).toThrow()
    })
})

it('quotes identifiers', () => {
    expect(quoteIdentifier('we`ird')).toBe('`we``ird`')
})
