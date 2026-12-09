import { writeFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CliError, run, type Api } from '../../src/cli.js'
import { createDatabase, dropDatabase, query, testApp } from './helpers.js'

const target = 'strata_it_cli'
const context = testApp()

const api: Api = async (method, url, body) => {
    const response = await context.app.inject({
        method,
        url,
        headers: body === undefined
            ? {}
            : {
                'x-strata': '1',
            },
        payload: body as Record<string, unknown> | undefined,
    })

    if (response.statusCode >= 400) {
        throw new CliError(response.json().error)
    }

    return response.json()
}

const cli = async (...argv: string[]): Promise<string[]> => {
    const lines: string[] = []
    await run(argv, api, (line) => {
        lines.push(line)
    })

    return lines
}

beforeAll(async () => {
    await createDatabase(target)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(target)
})

describe('command line', () => {
    it('saves a state, lists it and restores it only with the confirmation', async () => {
        const saved = await cli('save', target, 'Before migration')

        expect(saved.at(-1)).toBe('Saved')
        expect((await cli('states', target)).join('\n')).toContain('Before migration')

        await query(`DELETE FROM \`${target}\`.settings`)

        await expect(cli('restore', target, 'Before migration')).rejects.toThrow(`--confirm ${target}`)
        await expect(cli('restore', target, 'Missing state', '--confirm', target)).rejects.toThrow('No state')

        const restored = await cli('restore', target, 'Before migration', '--confirm', target)
        const rows = await query<{
            total: number
        }>(`SELECT COUNT(*) AS total FROM \`${target}\`.settings`)

        expect(restored.at(-1)).toContain('Restored')
        expect(Number(rows[0].total)).toBeGreaterThan(0)
    })

    it('measures queries before a migration and reports the ones it made worse', async () => {
        await query(`ALTER TABLE \`${target}\`.orders ADD COLUMN legacy_note VARCHAR(20) NULL`)
        await cli('save', target, 'Before index change')
        const file = '/tmp/strata-it-check.sql'
        writeFileSync(file, [
            'SELECT id, total FROM orders WHERE created_at = \'2024-02-03 00:00:00\'',
            'SELECT legacy_note FROM orders WHERE id = 5',
            'SELECT value FROM settings WHERE name = \'theme\'',
        ].join(';\n'))

        const measured = await cli('check', target, '--baseline', '--queries', file)

        expect(measured[0]).toBe(`Measured 3 queries of ${target}`)
        expect(measured.join('\n')).not.toContain('fails')

        await query(`DROP INDEX orders_created_at ON \`${target}\`.orders`)
        await query(`ALTER TABLE \`${target}\`.orders DROP COLUMN legacy_note`)

        const lines: string[] = []
        const failure = await run(['check', target, '--min-ms', '0'], api, (line) => {
            lines.push(line)
        }).catch((error: unknown) => error as Error)
        const output = lines.join('\n')
        const back = /^To go back to "Before index change", saved .*: strata restore (\S+) (\S+) --confirm (\S+)$/m
            .exec(String((failure as Error).message))

        expect(failure).toBeInstanceOf(CliError)
        expect((failure as Error).message).toMatch(new RegExp(`^2 queries of ${target} got worse\n`))
        expect(output).toMatch(/^broken {2}.*legacy_note/m)
        expect(output).toMatch(/^(slower|plan) .*orders: index lookup → full table scan/m)
        expect(output).toMatch(/try: .*INDEX .*created_at/)
        expect(output).toContain('1 unchanged')
        expect(back?.[1]).toBe(target)
        expect(back?.[3]).toBe(target)
        await expect(cli('check', target, '--threshold', '1')).rejects.toThrow('above 1')

        await cli('restore', target, String(back?.[2]), '--confirm', target)
        const after = await cli('check', target)

        expect(after.at(-1)).toBe(`3 queries of ${target} checked: 0 got worse, 3 unchanged`)
    })

    it('lists databases and rejects unknown connections and commands', async () => {
        expect((await cli('databases')).join('\n')).toContain(target)
        await expect(cli('states', target, '--connection', 'nope')).rejects.toThrow('Unknown connection')
        await expect(cli('explode', target)).rejects.toThrow('Unknown command')
        expect((await cli('--help'))[0]).toContain('Usage: strata')
    })

    it('says how to add a connection when there is none', async () => {
        const empty: Api = async () => []

        await expect(run(['databases'], empty, () => undefined)).rejects.toThrow('no connections yet')
    })
})
