import type { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { snapshotPrefix } from '../../access.js'
import { qualified, quoteIdentifier } from '../../sql.js'
import {
    findSuspects,
    newSalt,
    sampledColumns,
    type RuleResolver,
} from '../anonymize.js'
import type { AnonymizedImport } from '../engine.js'
import type { ImportProgress } from '../types.js'
import { applyRules, sampleColumns } from './anonymize.js'
import { select, type Client } from './client.js'
import { retargetDefinitions } from './copy.js'
import { listColumns } from './introspect.js'
import { createDefinitions, dropDefinition, readState, tablesIn, withSnapshotConnection } from './snapshots.js'
import { importSql } from './transfer.js'

export const stagingPrefix = `${snapshotPrefix}anon_`

const dropStaleStaging = async (client: Client): Promise<void> => {
    const stale = await select<{
        name: string
    }>(client, 'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ?', [
        `${stagingPrefix.replaceAll('_', '\\_')}%`,
    ])
    const dayAgo = Date.now() - 86400000

    for (const { name } of stale) {
        const started = Number.parseInt(name.slice(stagingPrefix.length).split('_')[0] ?? '', 36)

        if (Number.isFinite(started) && started < dayAgo) {
            await withSnapshotConnection(client, (connection) =>
                connection.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`))
        }
    }
}

export const importAnonymized = async (
    client: Client,
    database: string,
    input: Readable,
    onProgress: (progress: ImportProgress) => void,
    resolve: RuleResolver,
): Promise<AnonymizedImport> => {
    await dropStaleStaging(client)
    const staging = `${stagingPrefix}${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`

    return withSnapshotConnection(client, async (connection) => {
        const target = await readState(connection, database)
        await connection.query(`CREATE DATABASE ${quoteIdentifier(staging)} CHARACTER SET ${target.charset}
            COLLATE ${target.collation}`)

        try {
            const result = await importSql(client, staging, input, onProgress, true)
            onProgress({
                bytes: result.bytes,
                table: null,
                tables: result.tables,
                anonymizing: true,
            })
            const state = await readState(connection, staging)

            for (const definition of [...state.definitions].reverse()) {
                await dropDefinition(connection, staging, definition)
            }

            const columns = await listColumns(client, staging)
            const samples = await sampleColumns(connection, staging, sampledColumns(columns))
            const { rules, missing, kept } = resolve(columns, samples)
            const applied = await applyRules(connection, staging, rules, columns, newSalt(), (table) => onProgress({
                bytes: result.bytes,
                table,
                tables: result.tables,
                anonymizing: true,
            }))
            const suspects = findSuspects(columns, samples, [...rules, ...kept])
            const tables = await tablesIn(connection, staging)
            const existing = new Set(await tablesIn(connection, database))

            for (const table of tables.filter((item) => existing.has(item))) {
                await connection.query(`DROP TABLE ${qualified(database, table)}`)
            }

            if (tables.length > 0) {
                await connection.query(`RENAME TABLE ${tables.map((table) => `${qualified(staging, table)} TO `
                    + qualified(database, table)).join(', ')}`)
            }

            const definitions = retargetDefinitions(state.definitions, staging, database)

            for (const definition of definitions) {
                await dropDefinition(connection, database, definition)
            }

            await createDefinitions(connection, database, definitions)

            return {
                ...result,
                anonymized: {
                    ...applied,
                    suspects,
                    missing,
                    kept,
                },
            }
        } finally {
            await connection.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(staging)}`)
        }
    })
}
