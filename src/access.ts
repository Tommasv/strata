import picomatch from 'picomatch'
import { currentRole } from './auth.js'
import type { ConnectionConfig, EngineKind } from './config.js'

export const snapshotPrefix = '__strata_'

export const metaTable = '__strata_meta'

const systemDatabases: Record<EngineKind, Set<string>> = {
    mariadb: new Set(['mysql', 'information_schema', 'performance_schema', 'sys']),
    postgres: new Set(['postgres', 'template0', 'template1']),
    sqlite: new Set(),
}

export class AccessError extends Error {
    readonly statusCode = 403
}

export class ConfirmationRequired extends Error {
    readonly statusCode = 409

    constructor(message: string, readonly confirmation: 'click' | 'typed', readonly expected: string | null) {
        super(message)
    }
}

export const isSystemDatabase = (database: string, engine: EngineKind = 'mariadb'): boolean =>
    systemDatabases[engine].has(engine === 'mariadb' ? database.toLowerCase() : database)

export const isSnapshotDatabase = (database: string): boolean => database.startsWith(snapshotPrefix)

export const connectionReadOnlyReason = (connection: ConnectionConfig): string | null => {
    if (connection.mode !== 'readWrite') {
        return `Connection ${connection.label} is read-only`
    }

    if (currentRole(connection.id) !== 'write') {
        return `Your account can only read connection ${connection.label}`
    }

    return null
}

export const isConnectionWritable = (connection: ConnectionConfig): boolean =>
    connectionReadOnlyReason(connection) === null

export const writeBlockReason = (connection: ConnectionConfig, database: string): string | null => {
    const connectionReason = connectionReadOnlyReason(connection)

    if (connectionReason !== null) {
        return connectionReason
    }

    if (isSystemDatabase(database, connection.engine)) {
        return `${database} is a system database and is always read-only`
    }

    if (isSnapshotDatabase(database)) {
        return `${database} stores a saved state and is always read-only`
    }

    if (! connection.writable.some((pattern) => picomatch.isMatch(database, pattern))) {
        return `${database} is not in the writable list of connection ${connection.label}`
    }

    return null
}

export const canWrite = (connection: ConnectionConfig, database: string): boolean =>
    writeBlockReason(connection, database) === null

export const assertWritable = (connection: ConnectionConfig, database: string): void => {
    const reason = writeBlockReason(connection, database)

    if (reason !== null) {
        throw new AccessError(reason)
    }
}

export const assertTypedConfirmation = (expected: string, given: string | undefined, message: string): void => {
    if (given !== expected) {
        throw new ConfirmationRequired(message, 'typed', expected)
    }
}

const hostnameOf = (value: string): string => {
    if (value.startsWith('[')) {
        return value.slice(0, value.indexOf(']') + 1)
    }

    return value.split(':')[0]
}

export const isAllowedHost = (allowedHosts: string[], hostHeader: string | undefined): boolean => {
    if (hostHeader === undefined || hostHeader === '') {
        return false
    }

    const hostname = hostnameOf(hostHeader.toLowerCase())

    return allowedHosts.some((pattern) => pattern === hostname || picomatch.isMatch(hostname, pattern, {
        dot: true,
    }))
}

export const isAllowedOrigin = (allowedHosts: string[], origin: string | undefined): boolean => {
    if (origin === undefined) {
        return true
    }

    try {
        return isAllowedHost(allowedHosts, new URL(origin).host)
    } catch {
        return false
    }
}
