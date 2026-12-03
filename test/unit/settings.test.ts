import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { createSecretBox } from '../../src/secrets.js'
import { createSettings } from '../../src/settings.js'
import { createStore, type Store } from '../../src/store.js'

const directories: string[] = []
const stores: Store[] = []

const dataDir = (): string => {
    const directory = mkdtempSync(join(tmpdir(), 'strata-settings-'))
    directories.push(directory)

    return directory
}

const setup = (source: string) => {
    const directory = dataDir()
    const store = createStore(':memory:')
    stores.push(store)
    const box = createSecretBox(directory)

    return {
        store,
        box,
        directory,
        settings: () => createSettings({
            source,
            store,
            box,
        }),
    }
}

const fileSource = `
queryTimeoutSeconds: 45
users:
    - name: tom
      passwordHash: scrypt$x
      admin: true
      access:
          local: write
connections:
    - id: local
      host: db
      password: from-file
    - id: fixed-ai
      host: db
      ai: false
`

const appConnection = {
    id: 'staging',
    label: 'Staging',
    engine: 'mysql',
    host: 'staging-db',
    port: 3307,
    user: 'app',
    password: 'stage-secret',
    environment: 'staging',
}

afterEach(() => {
    for (const store of stores.splice(0)) {
        store.close()
    }

    for (const directory of directories.splice(0)) {
        rmSync(directory, {
            recursive: true,
            force: true,
        })
    }
})

describe('secret box', () => {
    it('creates a private key once and opens what it sealed', () => {
        const directory = dataDir()
        const box = createSecretBox(directory)
        const sealed = box.seal('hunter2 hunter2')

        expect(statSync(join(directory, 'secret.key')).mode & 0o777).toBe(0o600)
        expect(sealed).toMatch(/^v1\./)
        expect(sealed).not.toContain('hunter2')
        expect(box.seal('hunter2 hunter2')).not.toBe(sealed)
        expect(createSecretBox(directory).open(sealed)).toBe('hunter2 hunter2')
    })

    it('refuses a secret sealed with another key', () => {
        const sealed = createSecretBox(dataDir()).seal('value')

        expect(() => createSecretBox(dataDir()).open(sealed)).toThrow('secret.key in the data directory has changed')
    })

    it('rejects a damaged key file', () => {
        const directory = dataDir()
        writeFileSync(join(directory, 'secret.key'), 'short')

        expect(() => createSecretBox(directory)).toThrow('must hold 32 random bytes')
    })
})

describe('settings', () => {
    it('lets the file win and fills the rest from the app', () => {
        const { settings } = setup(fileSource)
        settings().updateGeneral({
            resultRowLimit: 250,
        })

        expect(() => settings().updateGeneral({
            queryTimeoutSeconds: 10,
        })).toThrow('set in the connections file')
        expect(() => settings().updateGeneral({
            resultRowLimit: 0,
        })).toThrow('whole number from 1 to 100000')

        const effective = settings().effective()
        const general = settings().view().general

        expect(effective.queryTimeoutSeconds).toBe(45)
        expect(effective.resultRowLimit).toBe(250)
        expect(general.queryTimeoutSeconds).toMatchObject({
            value: 45,
            fixed: true,
        })
        expect(general.resultRowLimit).toMatchObject({
            value: 250,
            fixed: false,
        })
    })

    it('keeps the AI key write-only and encrypted', () => {
        const { settings, store } = setup(fileSource)
        settings().updateAi({
            apiKey: 'sk-ant-test-1234567890abcd',
            model: 'claude-sonnet-5-5',
            effort: 'medium',
        })
        settings().updateAi({
            model: 'claude-opus-5-5',
        })
        const view = settings().view()

        expect(JSON.stringify(store.readSetting('ai'))).not.toContain('sk-ant')
        expect(JSON.stringify(view)).not.toContain('sk-ant')
        expect(view.ai).toMatchObject({
            fixed: false,
            model: 'claude-opus-5-5',
            effort: 'medium',
            keySet: true,
            keyHint: '…abcd',
        })
        expect(settings().effective().ai?.apiKey).toBe('sk-ant-test-1234567890abcd')

        settings().updateAi({
            clearKey: true,
        })

        expect(settings().view().ai.keySet).toBe(false)
        expect(settings().effective().ai).toBeNull()
        expect(() => settings().updateAi({
            effort: 'extreme',
        })).toThrow('effort must be one of')
    })

    it('locks AI when the file sets it', () => {
        process.env.STRATA_TEST_SETTINGS_KEY = 'file-key-value'
        const { settings } = setup(`ai:\n    apiKeyEnv: STRATA_TEST_SETTINGS_KEY\n${fileSource}`)

        expect(() => settings().updateAi({
            apiKey: 'other',
        })).toThrow('AI is set in the connections file')
        expect(settings().view().ai).toMatchObject({
            fixed: true,
            keySet: true,
            keyHint: null,
        })
    })

    it('turns AI on for a file connection unless the file decides', () => {
        const { settings } = setup(fileSource)
        settings().setConnectionAi('local', true)

        expect(() => settings().setConnectionAi('fixed-ai', true)).toThrow('set for this connection')
        expect(settings().effective().connections.map((connection) => [connection.id, connection.ai]))
            .toEqual([['local', true], ['fixed-ai', false]])
    })

    it('adds, changes and removes a connection with sealed secrets', () => {
        const { settings, store } = setup(fileSource)
        settings().createConnection(appConnection)

        expect(JSON.stringify(store.listConnections())).not.toContain('stage-secret')

        const added = settings().effective().connections.find((connection) => connection.id === 'staging')

        expect(added).toMatchObject({
            engine: 'mariadb',
            host: 'staging-db',
            port: 3307,
            password: 'stage-secret',
            environment: 'staging',
            origin: 'app',
        })
        expect(settings().view().connections.find((connection) => connection.id === 'staging')).toMatchObject({
            origin: 'app',
            passwordSet: true,
        })
        expect(JSON.stringify(settings().view())).not.toContain('stage-secret')

        settings().updateConnection('staging', {
            ...appConnection,
            id: 'renamed',
            password: undefined,
            label: 'Staging copy',
        })
        const changed = settings().effective().connections.find((connection) => connection.id === 'staging')

        expect(changed?.label).toBe('Staging copy')
        expect(changed?.password).toBe('stage-secret')

        settings().deleteConnection('staging')

        expect(settings().effective().connections.map((connection) => connection.id)).toEqual(['local', 'fixed-ai'])
    })

    it('refuses to touch or shadow a connection from the file', () => {
        const { settings } = setup(fileSource)

        expect(() => settings().createConnection({
            ...appConnection,
            id: 'local',
        })).toThrow('already exists')
        expect(() => settings().updateConnection('local', appConnection)).toThrow('set in the connections file')
        expect(() => settings().deleteConnection('local')).toThrow('set in the connections file')
    })

    it('keeps a connection that a user of the file can reach', () => {
        const directory = dataDir()
        const store = createStore(':memory:')
        stores.push(store)
        const box = createSecretBox(directory)
        createSettings({
            source: '',
            store,
            box,
        }).createConnection(appConnection)
        const settings = createSettings({
            source: 'users: [{name: ann, passwordHash: scrypt$x, access: {staging: read}}]',
            store,
            box,
        })

        expect(() => settings.deleteConnection('staging')).toThrow('User ann has access to staging')
    })

    it('validates a new connection before storing it', () => {
        const { settings } = setup('')

        expect(() => settings().createConnection({
            ...appConnection,
            id: 'bad id',
        })).toThrow('only letters, digits')
        expect(() => settings().createConnection({
            ...appConnection,
            color: 'red',
        })).toThrow('#rrggbb')
        expect(() => settings().createConnection({
            ...appConnection,
            port: 70000,
        })).toThrow('1 to 65535')
        expect(() => settings().createConnection({
            ...appConnection,
            host: '',
        })).toThrow()
        expect(() => settings().createConnection({
            ...appConnection,
            ssh: {
                host: 'bastion',
                user: 'deploy',
                privateKey: 'not a key',
            },
        })).toThrow('The SSH private key cannot be read')
    })

    it('stores an SSH tunnel and keeps the key when it is left empty', () => {
        const { settings, store } = setup('')
        const keys = utils.generateKeyPairSync('ed25519')
        settings().createConnection({
            ...appConnection,
            ssh: {
                host: 'bastion',
                user: 'deploy',
                privateKey: keys.private,
                hostKey: 'SHA256:abcDEF123+/',
            },
        })
        settings().updateConnection('staging', {
            ...appConnection,
            ssh: {
                host: 'bastion2',
                user: 'deploy',
                privateKey: '',
                hostKey: 'SHA256:abcDEF123+/',
            },
        })
        const ssh = settings().effective().connections[0].ssh

        expect(JSON.stringify(store.listConnections())).not.toContain('PRIVATE KEY')
        expect(ssh?.host).toBe('bastion2')
        expect(ssh?.privateKey.trim()).toBe(keys.private.trim())
        expect(settings().view().connections[0].ssh).toEqual({
            host: 'bastion2',
            port: 22,
            user: 'deploy',
            hostKey: 'SHA256:abcDEF123+/',
            keySet: true,
            passphraseSet: false,
        })
    })

    it('reports a secret that can no longer be decrypted instead of failing', () => {
        const { settings, directory } = setup('')
        settings().createConnection(appConnection)
        writeFileSync(join(directory, 'secret.key'), `${Buffer.alloc(32, 7).toString('base64')}\n`)
        const store = stores[stores.length - 1]
        const reopened = createSettings({
            source: '',
            store,
            box: createSecretBox(directory),
        })

        expect(readFileSync(join(directory, 'secret.key'), 'utf8')).not.toBe('')
        expect(reopened.effective().connections[0].problem).toContain('secret.key in the data directory has changed')
    })
})
