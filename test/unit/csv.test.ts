import { describe, expect, it } from 'vitest'
import { parseCsv } from '../../src/drivers/mariadb/transfer.js'

const collect = async (chunks: string[]): Promise<string[][]> => {
    const rows: string[][] = []

    for await (const row of parseCsv(chunks)) {
        rows.push(row)
    }

    return rows
}

describe('parseCsv', () => {
    it('handles quotes, escaped quotes, commas, newlines and CRLF', async () => {
        expect(await collect(['a,b\r\n"x, y","he said ""hi"""\n', '"multi\nline",last'])).toEqual([
            ['a', 'b'],
            ['x, y', 'he said "hi"'],
            ['multi\nline', 'last'],
        ])
    })

    it('handles quotes split across chunks', async () => {
        expect(await collect(['"a"', '"b",c\n'])).toEqual([['a"b', 'c']])
    })
})
