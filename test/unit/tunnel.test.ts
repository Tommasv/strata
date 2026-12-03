import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parseConnection } from '../../src/config.js'
import { fingerprint } from '../../src/tunnel.js'

const directory = mkdtempSync(join(tmpdir(), 'strata-ssh-'))
const keyFile = join(directory, 'id_test')
writeFileSync(keyFile, 'made-up key')

afterAll(() => {
    rmSync(directory, {
        recursive: true,
        force: true,
    })
})

describe('ssh settings', () => {
    it('reads the key and defaults the port', () => {
        const connection = parseConnection({
            id: 'app',
            host: 'db.internal',
            ssh: {
                host: 'ssh.example.com',
                user: 'app',
                privateKeyFile: keyFile,
                hostKey: 'SHA256:abc',
            },
        }, 0)

        expect(connection.ssh).toEqual({
            host: 'ssh.example.com',
            port: 22,
            user: 'app',
            privateKey: 'made-up key',
            passphrase: undefined,
            hostKey: 'SHA256:abc',
        })
        expect(connection.problem).toBeNull()
        expect(connection.remote).toBeNull()
    })

    it('reports a missing key file or passphrase as a connection problem', () => {
        const missing = parseConnection({
            host: 'db',
            ssh: {
                host: 's',
                user: 'u',
                privateKeyFile: join(directory, 'nope'),
            },
        }, 0)
        const passphrase = parseConnection({
            host: 'db',
            ssh: {
                host: 's',
                user: 'u',
                privateKeyFile: keyFile,
                passphraseEnv: 'STRATA_TEST_MISSING_PASSPHRASE',
            },
        }, 0)

        expect(missing.problem).toContain('does not exist')
        expect(passphrase.problem).toContain('STRATA_TEST_MISSING_PASSPHRASE')
    })

    it('rejects incomplete settings, bad fingerprints and SQLite', () => {
        expect(() => parseConnection({
            host: 'db',
            ssh: {
                host: 's',
            },
        }, 0)).toThrow('host and user')
        expect(() => parseConnection({
            host: 'db',
            ssh: {
                host: 's',
                user: 'u',
                privateKeyFile: keyFile,
                hostKey: 'MD5:aa',
            },
        }, 0)).toThrow('SHA256')
        expect(() => parseConnection({
            engine: 'sqlite',
            path: '/data',
            ssh: {
                host: 's',
                user: 'u',
                privateKeyFile: keyFile,
            },
        }, 0)).toThrow('not supported')
    })

    it('prints fingerprints like ssh-keygen', () => {
        expect(fingerprint(Buffer.from('key'))).toBe('SHA256:LHDhK3oGRvkiefQnx7OOczTY5Tic/xZ6HcMOc/gmtoM')
    })
})
