import { describe, expect, it } from 'vitest'
import { arrange } from '../../ui/src/columnLayout.js'
import { formatRows } from '../../ui/src/rowCopy.js'

const rows = [
    {
        id: 1,
        name: 'O\'Brien, "Bob"',
        note: null,
        data: {
            binary: true as const,
            length: 2,
            hex: 'CAFE',
        },
    },
]
const columns = ['id', 'name', 'note', 'data']

describe('copying rows', () => {
    it('quotes CSV fields that need it and keeps TSV on one line', () => {
        expect(formatRows(rows, columns, 'csv', 'users', 'mariadb'))
            .toBe('id,name,note,data\n1,"O\'Brien, ""Bob""",,0xCAFE')
        expect(formatRows([
            {
                text: 'a\tb\nc',
            },
        ], ['text'], 'tsv', 'users', 'mariadb')).toBe('text\na b c')
    })

    it('writes INSERT statements for MariaDB, PostgreSQL and SQLite', () => {
        expect(formatRows(rows, columns, 'sql', 'users', 'mariadb')).toBe(
            'INSERT INTO `users` (`id`, `name`, `note`, `data`) VALUES (1, \'O\'\'Brien, "Bob"\', NULL, X\'CAFE\');',
        )
        expect(formatRows(rows, columns, 'sql', 'audit.users', 'postgres')).toBe(
            'INSERT INTO "audit"."users" ("id", "name", "note", "data") '
                + 'VALUES (1, \'O\'\'Brien, "Bob"\', NULL, \'\\xCAFE\'::bytea);',
        )
        expect(formatRows([
            {
                path: 'C:\\temp',
            },
        ], ['path'], 'sql', 't', 'mariadb')).toBe('INSERT INTO `t` (`path`) VALUES (\'C:\\\\temp\');')
        expect(formatRows(rows, columns, 'sql', 'users', 'sqlite')).toBe(
            'INSERT INTO "users" ("id", "name", "note", "data") VALUES (1, \'O\'\'Brien, "Bob"\', NULL, X\'CAFE\');',
        )
    })

    it('keeps the stored column order and appends new columns', () => {
        expect(arrange(['a', 'b', 'c', 'd'], ['c', 'x', 'a'])).toEqual(['c', 'a', 'b', 'd'])
    })
})
