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
        ['SELECT \'into outfile\', `get_lock` FROM t', true],
        ['SELECT 1 --1\n', true],
        ['WITH x AS (SELECT \'delete\') SELECT * FROM x', true],
        ['/*!40101 SELECT 1 */', true],
        ['/*M!100000 CREATE OR REPLACE TABLE victim */ SELECT 1', false],
        ['/*!50000 DROP TABLE victim -- */ SELECT 1', false],
        ['SELECT 1 /*M!100000 INTO OUTFILE \'/tmp/x\' */', false],
        ['SELECT 1 /*!50000 INTO*/ OUTFILE \'/tmp/x\'', false],
        ['SELECT 1 INTO/*!*/OUTFILE \'/tmp/x\'', false],
        ['SELECT 1 INTO/* note */DUMPFILE \'/tmp/x\'', false],
        ['SELECT \'a\\\' INTO OUTFILE \'/tmp/x\' -- \'', false],
        ['SELECT GET_LOCK(\'x\', 0)', false],
        ['SELECT LOAD_FILE(\'/etc/passwd\')', false],
        ['SELECT NEXTVAL(s)', false],
        ['SELECT NEXT VALUE FOR s', false],
    ])('%s → %s', (sql, expected) => {
        expect(isReadStatement(sql)).toBe(expected)
    })

    it.each([
        ['SELECT "into", $$ into $$ FROM t', true],
        ['SELECT E\'it\\\'s\' AS "x"', true],
        ['SELECT * INTO copy FROM t', false],
        ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', false],
        ['WITH a AS (SELECT 1\n# 1), b AS (DELETE FROM t RETURNING 1) SELECT 1', false],
        ['SELECT nextval(\'s\')', false],
        ['SELECT 1 /* /* nested */ INTO x */', true],
    ])('PostgreSQL: %s → %s', (sql, expected) => {
        expect(isReadStatement(sql, 'postgres')).toBe(expected)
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
        expect(() => planStatement('/*M!100000 USE other */ SELECT 1', 'app')).toThrow()
    })

    it('reads statements hidden in executable comments', () => {
        expect(planStatement('/*M!100000 CREATE OR REPLACE TABLE other.victim */ SELECT 1', 'app')).toMatchObject({
            read: false,
        })
        expect(planStatement('/*M!100000 CREATE OR REPLACE TABLE other.victim */ SELECT 1', 'app').databases)
            .toContain('other')
    })

    it.each([
        ['CREATE OR REPLACE TABLE other.victim SELECT 1', ['app', 'other']],
        ['CREATE VIEW `other`.v AS SELECT 1', ['app', 'other']],
        ['CREATE INDEX i ON other.t (a)', ['app', 'other']],
        ['CALL other.p()', ['app', 'other']],
        ['OPTIMIZE TABLE other.t', ['app', 'other']],
        ['ALTER TABLE t RENAME TO other.t', ['app', 'other']],
        ['CREATE VIEW v AS SELECT t.a FROM other.t JOIN x ON t.a = x.b', ['app']],
    ])('finds the database a statement the parser does not resolve writes to: %s', (sql, databases) => {
        expect(planStatement(sql, 'app').databases.toSorted()).toEqual(databases)
    })
})

it('quotes identifiers', () => {
    expect(quoteIdentifier('we`ird')).toBe('`we``ird`')
})
