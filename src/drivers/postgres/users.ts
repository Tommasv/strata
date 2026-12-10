import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { InvalidRequestError, NotFoundError } from '../errors.js'
import type { DatabaseUser, GrantLevel, UserChange, UserDatabaseAccess, UserStep } from '../types.js'
import { hiddenPassword, shownSql, step } from '../users.js'
import { inTransaction, select, withConnection, type PgClient } from './client.js'
import { literal, quote, userSchemas } from './sql.js'

type RoleRow = {
    name: string
    login: boolean
    superuser: boolean
    create_db: boolean
    create_role: boolean
    replication: boolean
    own: boolean
}

type AclRow = {
    database: string
    owner: string
    grantee: string | null
    privilege: string | null
}

type LevelRow = {
    tables: number
    readable: number
    writable: number
    full: number
}

const scramVerifier = (password: string): string => {
    const salt = randomBytes(16)
    const iterations = 4096
    const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256')
    const clientKey = createHmac('sha256', salted).update('Client Key').digest()
    const storedKey = createHash('sha256').update(clientKey).digest()
    const serverKey = createHmac('sha256', salted).update('Server Key').digest()

    return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:`
        + serverKey.toString('base64')
}

const connectable = async (client: PgClient): Promise<string[]> => (await select<{
    name: string
}>(client.pool(client.config.database), `
    SELECT datname AS name FROM pg_database
    WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
    ORDER BY datname
`)).map((row) => row.name)

const levelIn = async (client: PgClient, database: string, role: string, privileges: string[]):
    Promise<UserDatabaseAccess['level']> => {
    const [row] = await select<LevelRow>(client.pool(database), `
        SELECT count(*)::int AS tables,
            count(*) FILTER (WHERE has_table_privilege($1, c.oid, 'SELECT'))::int AS readable,
            count(*) FILTER (WHERE has_table_privilege($1, c.oid, 'SELECT') AND has_table_privilege($1, c.oid, 'INSERT')
                AND has_table_privilege($1, c.oid, 'UPDATE') AND has_table_privilege($1, c.oid, 'DELETE'))::int
                AS writable,
            count(*) FILTER (WHERE has_table_privilege($1, c.oid, 'SELECT') AND has_table_privilege($1, c.oid, 'INSERT')
                AND has_table_privilege($1, c.oid, 'UPDATE') AND has_table_privilege($1, c.oid, 'DELETE')
                AND has_table_privilege($1, c.oid, 'TRUNCATE') AND has_table_privilege($1, c.oid, 'REFERENCES')
                AND has_table_privilege($1, c.oid, 'TRIGGER'))::int AS full
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${userSchemas('n.nspname')}
    `, [role])

    if (privileges.includes('CREATE') && row.full === row.tables) {
        return 'full'
    }

    if (row.tables === 0) {
        return 'custom'
    }

    if (row.writable === row.tables) {
        return 'write'
    }

    return row.readable === row.tables ? 'read' : 'custom'
}

export const listUsers = async (client: PgClient): Promise<DatabaseUser[]> => {
    const pool = client.pool(client.config.database)
    const roles = await select<RoleRow>(pool, `
        SELECT rolname AS name, rolcanlogin AS login, rolsuper AS superuser, rolcreatedb AS create_db,
            rolcreaterole AS create_role, rolreplication AS replication, rolname = current_user AS own
        FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY rolname
    `)
    const acl = await select<AclRow>(pool, `
        SELECT d.datname AS database, pg_get_userbyid(d.datdba) AS owner, r.rolname AS grantee,
            a.privilege_type AS privilege
        FROM pg_database d
        LEFT JOIN LATERAL aclexplode(d.datacl) a ON true
        LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE NOT d.datistemplate
        ORDER BY d.datname
    `)
    const reachable = new Set(await connectable(client))

    return Promise.all(roles.map(async (role) => {
        const databases = new Map<string, Set<string>>()
        const owned = new Set(acl.filter((row) => row.owner === role.name).map((row) => row.database))

        for (const row of acl) {
            if (row.grantee === role.name && row.privilege !== null && ! owned.has(row.database)) {
                databases.set(row.database, (databases.get(row.database) ?? new Set()).add(row.privilege))
            }
        }

        const access: UserDatabaseAccess[] = [
            ...[...owned].map((database) => ({
                database,
                level: 'owner' as const,
                privileges: ['owner'],
            })),
            ...await Promise.all([...databases.entries()].map(async ([database, set]) => ({
                database,
                level: role.superuser || ! reachable.has(database)
                    ? 'custom' as const
                    : await levelIn(client, database, role.name, [...set]),
                privileges: [...set].sort(),
            }))),
        ]

        return {
            name: role.name,
            host: null,
            login: role.login,
            superuser: role.superuser,
            attributes: [
                ...role.create_db ? ['create databases'] : [],
                ...role.create_role ? ['create roles'] : [],
                ...role.replication ? ['replication'] : [],
            ],
            own: role.own,
            databases: access.sort((a, b) => a.database.localeCompare(b.database)),
            grants: [],
        }
    }))
}

const schemasOf = async (client: PgClient, database: string): Promise<string[]> => (await select<{
    name: string
}>(client.pool(database), `SELECT nspname AS name FROM pg_namespace WHERE ${userSchemas('nspname')}
    ORDER BY nspname`)).map((row) => row.name)

const grants: Record<GrantLevel, {
    database: string
    schema: string
    tables: string
    sequences: string
}> = {
    read: {
        database: 'CONNECT',
        schema: 'USAGE',
        tables: 'SELECT',
        sequences: 'SELECT',
    },
    write: {
        database: 'CONNECT, TEMPORARY',
        schema: 'USAGE',
        tables: 'SELECT, INSERT, UPDATE, DELETE',
        sequences: 'USAGE, SELECT, UPDATE',
    },
    full: {
        database: 'ALL',
        schema: 'ALL',
        tables: 'ALL',
        sequences: 'ALL',
    },
}

const grantSteps = async (client: PgClient, database: string, role: string, level: GrantLevel | 'none'):
    Promise<UserStep[]> => {
    const schemas = await schemasOf(client, database)
    const name = quote(role)
    const inDatabase = (sql: string) => step(sql, sql, database)
    const steps = [
        inDatabase(`REVOKE ALL ON DATABASE ${quote(database)} FROM ${name}`),
        ...schemas.flatMap((schema) => [
            `REVOKE ALL ON ALL TABLES IN SCHEMA ${quote(schema)} FROM ${name}`,
            `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${quote(schema)} FROM ${name}`,
            `ALTER DEFAULT PRIVILEGES IN SCHEMA ${quote(schema)} REVOKE ALL ON TABLES FROM ${name}`,
            `ALTER DEFAULT PRIVILEGES IN SCHEMA ${quote(schema)} REVOKE ALL ON SEQUENCES FROM ${name}`,
            `REVOKE ALL ON SCHEMA ${quote(schema)} FROM ${name}`,
        ].map(inDatabase)),
    ]

    if (level === 'none') {
        return steps
    }

    const preset = grants[level]

    return [
        ...steps,
        inDatabase(`GRANT ${preset.database} ON DATABASE ${quote(database)} TO ${name}`),
        ...schemas.flatMap((schema) => [
            `GRANT ${preset.schema} ON SCHEMA ${quote(schema)} TO ${name}`,
            `GRANT ${preset.tables} ON ALL TABLES IN SCHEMA ${quote(schema)} TO ${name}`,
            `GRANT ${preset.sequences} ON ALL SEQUENCES IN SCHEMA ${quote(schema)} TO ${name}`,
            `ALTER DEFAULT PRIVILEGES IN SCHEMA ${quote(schema)} GRANT ${preset.tables} ON TABLES TO ${name}`,
            `ALTER DEFAULT PRIVILEGES IN SCHEMA ${quote(schema)} GRANT ${preset.sequences} ON SEQUENCES TO ${name}`,
        ].map(inDatabase)),
    ]
}

const planSteps = async (client: PgClient, change: UserChange): Promise<UserStep[]> => {
    const name = quote(change.name)
    const [existing] = await select<{
        own: boolean
    }>(client.pool(client.config.database), 'SELECT rolname = current_user AS own FROM pg_roles WHERE rolname = $1',
        [change.name])

    if (change.action === 'create') {
        if (existing !== undefined) {
            throw new InvalidRequestError(`Role ${change.name} already exists`)
        }

        return [
            step(`CREATE ROLE ${name} LOGIN PASSWORD ${literal(scramVerifier(change.password))}`,
                `CREATE ROLE ${name} LOGIN PASSWORD '${hiddenPassword}'`),
            ...change.database === null || change.level === null
                ? []
                : await grantSteps(client, change.database, change.name, change.level),
        ]
    }

    if (existing === undefined) {
        throw new NotFoundError(`Role ${change.name} does not exist`)
    }

    if (existing.own) {
        throw new InvalidRequestError('Strata connects as this role; change it outside Strata')
    }

    switch (change.action) {
        case 'password':
            return [step(`ALTER ROLE ${name} PASSWORD ${literal(scramVerifier(change.password))}`,
                `ALTER ROLE ${name} PASSWORD '${hiddenPassword}'`)]
        case 'grant':
            return grantSteps(client, change.database, change.name, change.level)
        case 'drop':
            return [
                ...(await connectable(client)).flatMap((database) => [
                    `REASSIGN OWNED BY ${name} TO CURRENT_USER`,
                    `DROP OWNED BY ${name}`,
                ].map((sql) => step(sql, sql, database))),
                step(`DROP ROLE ${name}`),
            ]
    }
}

export const changeUser = async (client: PgClient, change: UserChange, run: boolean): Promise<string> => {
    const steps = await planSteps(client, change)

    if (run) {
        const groups: Array<{
            database: string
            steps: UserStep[]
        }> = []

        for (const item of steps) {
            const database = item.database ?? client.config.database
            const last = groups.at(-1)

            if (last?.database === database) {
                last.steps.push(item)
            } else {
                groups.push({
                    database,
                    steps: [item],
                })
            }
        }

        for (const group of groups) {
            await withConnection(client, group.database, (connection) => inTransaction(connection, 'BEGIN',
                async () => {
                    for (const item of group.steps) {
                        await connection.query(item.sql)
                    }
                }))
        }
    }

    return shownSql(steps)
}
