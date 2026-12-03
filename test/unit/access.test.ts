import { describe, expect, it } from 'vitest'
import { canWrite, isAllowedHost, isAllowedOrigin, writeBlockReason } from '../../src/access.js'
import { parseConfigDocument, parseConnection } from '../../src/config.js'

const connection = parseConnection({
    id: 'local',
    host: 'db',
    mode: 'readWrite',
    writable: ['shop', 'test_*'],
}, 0)

describe('write permissions', () => {
    it('allows only databases on the writable list', () => {
        expect(canWrite(connection, 'shop')).toBe(true)
        expect(canWrite(connection, 'test_orders')).toBe(true)
        expect(canWrite(connection, 'shop_prod')).toBe(false)
    })

    it('never allows system or saved-state databases', () => {
        const everything = parseConnection({
            host: 'db',
            mode: 'readWrite',
            writable: ['*'],
        }, 0)

        expect(canWrite(everything, 'mysql')).toBe(false)
        expect(canWrite(everything, 'INFORMATION_SCHEMA')).toBe(false)
        expect(canWrite(everything, '__strata_abc')).toBe(false)
        expect(canWrite(everything, 'anything')).toBe(true)
    })

    it('defaults to read-only', () => {
        const readOnly = parseConnection({
            host: 'db',
            writable: ['*'],
        }, 0)

        expect(readOnly.mode).toBe('readOnly')
        expect(canWrite(readOnly, 'shop')).toBe(false)
    })
})

describe('host checks', () => {
    const allowed = parseConfigDocument('allowedHosts: [studio.example.dev]\nconnections: []').allowedHosts

    it('accepts local and configured hosts only', () => {
        expect(isAllowedHost(allowed, 'localhost:4590')).toBe(true)
        expect(isAllowedHost(allowed, '127.0.0.1:4590')).toBe(true)
        expect(isAllowedHost(allowed, '[::1]:4590')).toBe(true)
        expect(isAllowedHost(allowed, 'strata.localhost')).toBe(true)
        expect(isAllowedHost(allowed, 'studio.example.dev')).toBe(true)
        expect(isAllowedHost(allowed, 'attacker.example.com')).toBe(false)
        expect(isAllowedHost(allowed, undefined)).toBe(false)
    })

    it('rejects foreign origins', () => {
        expect(isAllowedOrigin(allowed, undefined)).toBe(true)
        expect(isAllowedOrigin(allowed, 'http://localhost:5173')).toBe(true)
        expect(isAllowedOrigin(allowed, 'https://attacker.example.com')).toBe(false)
        expect(isAllowedOrigin(allowed, 'null')).toBe(false)
    })
})

describe('configuration', () => {
    it('reads the password from an environment variable', () => {
        process.env.STRATA_TEST_PASSWORD = 'from-env'
        const config = parseConfigDocument(`
connections:
    - id: one
      host: db
      passwordEnv: STRATA_TEST_PASSWORD
`)

        expect(config.connections[0].password).toBe('from-env')
    })

    it('reports a missing password file instead of failing', () => {
        const config = parseConfigDocument('connections: [{id: a, host: x, passwordFile: /nonexistent/password}]')

        expect(config.connections[0].problem).toBe('Password file /nonexistent/password does not exist')
    })

    it('rejects duplicate ids and unsupported engines', () => {
        expect(() => parseConfigDocument('connections: [{id: a, host: x}, {id: a, host: y}]')).toThrow('unique')
        expect(() => parseConfigDocument('connections: [{id: a, host: x, engine: oracle}]')).toThrow('not supported')
    })

    it('reads PostgreSQL connections with their own defaults', () => {
        const [postgres, mysql] = parseConfigDocument(`
connections:
    - id: pg
      host: db
      engine: postgres
    - id: my
      host: db
      engine: mysql
`).connections

        expect(postgres.engine).toBe('postgres')
        expect(postgres.port).toBe(5432)
        expect(postgres.user).toBe('postgres')
        expect(postgres.database).toBe('postgres')
        expect(mysql.engine).toBe('mariadb')
        expect(mysql.port).toBe(3306)
    })

    it('treats the PostgreSQL maintenance databases as system databases', () => {
        const [connection] = parseConfigDocument(`
connections:
    - id: pg
      host: db
      engine: postgres
      mode: readWrite
      writable: ['*']
`).connections

        expect(writeBlockReason(connection, 'template1')).toContain('system database')
        expect(writeBlockReason(connection, 'shop')).toBeNull()
        expect(writeBlockReason({
            ...connection,
            engine: 'mariadb',
        }, 'template1')).toBeNull()
    })
})

describe('connection environment', () => {
    it('defaults to local and accepts staging and production', () => {
        expect(connection.environment).toBe('local')
        expect(parseConnection({
            host: 'db',
            environment: 'production',
        }, 0).environment).toBe('production')
        expect(() => parseConnection({
            host: 'db',
            environment: 'prod',
        }, 0)).toThrow('local, staging or production')
    })
})
