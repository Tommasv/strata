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

    it('lists databases and rejects unknown connections and commands', async () => {
        expect((await cli('databases')).join('\n')).toContain(target)
        await expect(cli('states', target, '--connection', 'nope')).rejects.toThrow('Unknown connection')
        await expect(cli('explode', target)).rejects.toThrow('Unknown command')
        expect((await cli('--help'))[0]).toContain('Usage: strata')
    })
})
