import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { describe, expect, it } from 'vitest'
import { planPostgresStatement } from '../../src/drivers/postgres/query.js'
import { ScriptGuard, statementTable } from '../../src/drivers/postgres/script.js'
import { dropNewerSettings } from '../../src/drivers/postgres/transfer.js'
import { formatSql, literal, splitPostgresStatements } from '../../src/drivers/postgres/sql.js'

describe('PostgreSQL statements', () => {
    it('splits on semicolons outside strings, identifiers, dollar quotes and comments', () => {
        expect(splitPostgresStatements(`
            CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $body$ SELECT 1; $body$;
            SELECT 'a;b', "x;y", E'it\\'s; fine' /* ; /* nested ; */ */;
            -- comment ; only
            SELECT $$;$$ # 1
        `)).toEqual([
            'CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $body$ SELECT 1; $body$',
            'SELECT \'a;b\', "x;y", E\'it\\\'s; fine\' /* ; /* nested ; */ */',
            '-- comment ; only\n            SELECT $$;$$ # 1',
        ])
    })

    it('does not start a dollar quote inside an identifier', () => {
        expect(splitPostgresStatements('SELECT 1 AS ž$a$; COMMIT; DROP TABLE t; SELECT 1 AS x$a$')).toEqual([
            'SELECT 1 AS ž$a$',
            'COMMIT',
            'DROP TABLE t',
            'SELECT 1 AS x$a$',
        ])
    })

    it('does not treat positional parameters as dollar quotes', () => {
        expect(splitPostgresStatements('SELECT $1; SELECT $2')).toEqual(['SELECT $1', 'SELECT $2'])
    })

    it('formats values as PostgreSQL literals', () => {
        expect(formatSql('UPDATE "t" SET "a" = $1, "b" = $2 WHERE "id" = $10', [
            'it\'s',
            null,
            ...Array.from({
                length: 7,
            }, () => 0),
            5,
        ])).toBe('UPDATE "t" SET "a" = \'it\'\'s\', "b" = NULL WHERE "id" = 5')
        expect(literal(Buffer.from([1, 255]))).toBe('\'\\x01ff\'::bytea')
        expect(literal(['a', 1])).toBe('ARRAY[\'a\', 1]')
        expect(literal(true)).toBe('TRUE')
    })

    it('classifies reads, writes and destructive statements', () => {
        expect(planPostgresStatement('WITH x AS (SELECT 1) SELECT * FROM x', 'shop').read).toBe(true)
        expect(planPostgresStatement('UPDATE orders SET status = \'paid\' WHERE id = 1', 'shop').risk)
            .toBe('write')
        expect(planPostgresStatement('DELETE FROM orders', 'shop')).toMatchObject({
            risk: 'dangerous',
            note: 'DELETE without WHERE changes every row',
        })
        expect(planPostgresStatement('DROP DATABASE "other ""db"""', 'shop').databases).toEqual(['other "db"'])
        expect(planPostgresStatement('DO $$ BEGIN END $$', 'shop').risk).toBe('dangerous')
    })

    it('refuses statements that act on the server', () => {
        for (const sql of [
            'ALTER SYSTEM SET work_mem = \'1GB\'',
            'GRANT ALL ON orders TO PUBLIC',
            'CREATE USER intruder',
            'SET SESSION AUTHORIZATION postgres',
            'SELECT pg_cancel_backend(42)',
            'SELECT set_config(\'search_path\', \'x\', false)',
            'COPY orders FROM PROGRAM \'id\'',
            'SELECT "pg_advisory_lock"(1)',
            'SELECT pg_catalog."pg_terminate_backend"(42)',
            'SELECT pg_advisory_lock/* /* nested */ */(1)',
            'SELECT U&"pg_advisory_lock"(1)',
            'SELECT query_to_xml(\'select 1\', true, false, \'\')',
            'SELECT dblink_exec(\'dbname=shop\', \'DROP TABLE orders\')',
            'SELECT pg_notify(\'channel\', \'x\')',
            'SELECT lo_export(1, \'/tmp/x\')',
            'SELECT pg_read_binary_file(\'/etc/passwd\')',
        ]) {
            expect(() => planPostgresStatement(sql, 'shop'), sql).toThrow('not allowed')
        }
    })

    it('does not refuse function names inside strings', () => {
        expect(planPostgresStatement('SELECT \'pg_read_file(x)\' AS note', 'shop').read).toBe(true)
    })
})

const guarded = async (script: string, chunkSize = 7): Promise<string[]> => {
    const statements: string[] = []
    const chunks = Array.from({
        length: Math.ceil(script.length / chunkSize),
    }, (_, index) => Buffer.from(script.slice(index * chunkSize, (index + 1) * chunkSize), 'latin1'))
    await pipeline(Readable.from(chunks), new ScriptGuard((statement) => statements.push(statement)), new Writable({
        write: (_chunk, _encoding, done) => done(),
    }))

    return statements
}

describe('PostgreSQL import guard', () => {
    it('passes SQL, dollar quotes, comments and COPY data split across chunks', async () => {
        expect(await guarded([
            '\\restrict key',
            'CREATE TABLE "my schema".items (id int);',
            'CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $fn$ SELECT \'\\x; \\! no\' $fn$;',
            '-- \\! not a command',
            '/* /* \\c nested */ */ INSERT INTO items VALUES (1);',
            'COPY public.items (id) FROM stdin;',
            '\\! data, not a command',
            '\\.',
            'SELECT E\'a\\\'b; \\! c\', $1;',
            '',
        ].join('\n'))).toEqual([
            'CREATE TABLE "my schema".items (id int)',
            'CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $fn$',
            'INSERT INTO items VALUES (1)',
            'COPY public.items (id) FROM stdin',
            'SELECT E\', $1',
        ])
    })

    it('refuses psql commands and COPY that reads files or runs programs', async () => {
        await expect(guarded('SELECT 1;\n\\! rm -rf /\n')).rejects.toThrow('psql command \\!')
        await expect(guarded('SELECT 1 \\gexec\n')).rejects.toThrow('psql command \\gexec')
        await expect(guarded('\\c other\n')).rejects.toThrow('switches databases')
        await expect(guarded('  \\restrict key\n')).rejects.toThrow('psql command \\restrict')
        await expect(guarded('COPY t FROM \'/etc/passwd\';')).rejects.toThrow('FROM stdin')
        await expect(guarded('COPY t FROM PROGRAM \'id\' WITH (FORMAT text, DELIMITER \'x\') -- stdin\n;'))
            .rejects.toThrow('FROM stdin')
    })

    it('names the table a statement creates or fills', () => {
        expect(statementTable('CREATE TABLE IF NOT EXISTS public.orders (id int)')).toBe('orders')
        expect(statementTable('COPY audit."Events" (id) FROM stdin')).toBe('audit.Events')
        expect(statementTable('INSERT INTO "items" VALUES (1)')).toBe('items')
        expect(statementTable('SELECT 1')).toBeNull()
    })
})

describe('dumps for older PostgreSQL servers', () => {
    it('drops settings older servers do not know and keeps everything else byte for byte', async () => {
        const dump = Buffer.from('SET statement_timeout = 0;\r\nSET transaction_timeout = 0;\r\n'
            + 'INSERT INTO t VALUES (\'Žluťoučký kůň\');\nSET transaction_timeout = 0;')
        const split = dump.indexOf(Buffer.from('ť')) + 1
        const chunks: Buffer[] = []

        const sink = new Writable({
            write(chunk: Buffer, _encoding, done) {
                chunks.push(chunk)
                done()
            },
        })

        await pipeline(Readable.from([dump.subarray(0, split), dump.subarray(split)]), dropNewerSettings(), sink)

        expect(Buffer.concat(chunks).toString('utf8'))
            .toBe('SET statement_timeout = 0;\r\nINSERT INTO t VALUES (\'Žluťoučký kůň\');\n')
    })
})
