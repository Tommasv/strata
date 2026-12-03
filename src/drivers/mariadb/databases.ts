import { assertWritable, isSnapshotDatabase, isSystemDatabase } from '../../access.js'
import { quoteIdentifier } from '../../sql.js'
import { DatabaseExistsError, InvalidRequestError } from '../errors.js'
import type { Collation } from '../types.js'
import { select, type Client } from './client.js'
import { databaseExists } from './introspect.js'

export { DatabaseExistsError }
export type { Collation }

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

export const listCollations = async (client: Client): Promise<Collation[]> => (await select<{
    name: string
    charset: string
    isDefault: string
}>(client, `
    SELECT COLLATION_NAME AS name, CHARACTER_SET_NAME AS charset, IS_DEFAULT AS isDefault
    FROM information_schema.COLLATIONS
    WHERE CHARACTER_SET_NAME IN ('utf8mb4', 'utf8mb3', 'latin1', 'latin2', 'cp1250', 'ascii', 'binary')
    ORDER BY CHARACTER_SET_NAME = 'utf8mb4' DESC, CHARACTER_SET_NAME, COLLATION_NAME
`)).map((row) => ({
    name: row.name,
    charset: row.charset,
    isDefault: row.isDefault === 'Yes',
}))

export const createDatabase = async (client: Client, name: string, collation: string): Promise<void> => {
    if (! namePattern.test(name)) {
        throw new InvalidRequestError('Use 1–64 letters, digits, underscores or dashes for the database name')
    }

    if (isSystemDatabase(name) || isSnapshotDatabase(name)) {
        throw new InvalidRequestError(`${name} is a reserved name`)
    }

    assertWritable(client.config, name)

    if (await databaseExists(client, name)) {
        throw new DatabaseExistsError(`Database ${name} already exists`)
    }

    const known = (await listCollations(client)).find((item) => item.name === collation)

    if (known === undefined) {
        throw new InvalidRequestError(`Unknown collation ${collation}`)
    }

    await client.pool.query(
        `CREATE DATABASE ${quoteIdentifier(name)} CHARACTER SET ${known.charset} COLLATE ${known.name}`,
    )
}
