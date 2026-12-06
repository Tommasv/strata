import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hookScript } from '../../src/cli.js'

const directories: string[] = []

const runHook = (script: string, branch: string, flag: string, from = 'master'): string[] => {
    const directory = mkdtempSync(join(tmpdir(), 'strata-hook-'))
    directories.push(directory)
    const calls = join(directory, 'calls')
    const fake = (name: string, body: string) => {
        writeFileSync(join(directory, name), `#!/bin/sh\n${body}\n`)
        chmodSync(join(directory, name), 0o755)
    }

    fake('git', [
        `[ "$1" = branch ] && printf '%s\\n' '${branch}'`,
        `[ "$1" = rev-parse ] && printf '%s\\n' '${from}'`,
        '[ "$1" = show-ref ] && [ "$4" != refs/heads/ ] && [ "$4" != refs/heads/abc123 ]',
        'exit $?',
    ].join('\n'))
    fake('docker', `for argument in "$@"; do printf '[%s]' "$argument" >> '${calls}'; done; echo >> '${calls}'`)
    writeFileSync(join(directory, 'hook'), script)
    writeFileSync(calls, '')
    execFileSync('sh', [join(directory, 'hook'), 'a1', 'b2', flag], {
        env: {
            PATH: `${directory}:/usr/bin:/bin`,
        },
    })

    return readFileSync(calls, 'utf8').split('\n').filter((line) => line !== '')
}

afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, {
            recursive: true,
            force: true,
        })
    }
})

describe('git hook', () => {
    it('switches every database to the checked out branch', () => {
        const script = hookScript(['shop', 'it\'s'], 'my strata', 'local')

        expect(runHook(script, 'feature/x', '1')).toEqual([
            '[exec][my strata][strata][switch][shop][feature/x][--from][master][--connection][local][--confirm][shop]',
            '[exec][my strata][strata][switch][it\'s][feature/x][--from][master][--connection][local][--confirm]'
                + '[it\'s]',
        ])
    })

    it('passes no previous branch when HEAD was detached before', () => {
        expect(runHook(hookScript(['shop'], 'strata', null), 'feature/x', '1', 'abc123')).toEqual([
            '[exec][strata][strata][switch][shop][feature/x][--from][][--confirm][shop]',
        ])
    })

    it('does nothing for a file checkout or a detached HEAD', () => {
        const script = hookScript(['shop'], 'strata', null)

        expect(runHook(script, 'feature/x', '0')).toEqual([])
        expect(runHook(script, '', '1')).toEqual([])
    })
})
