import { createHash } from 'node:crypto'
import { escape } from 'mysql2'
import { quoteIdentifier } from '../../sql.js'
import { InvalidRequestError, NotFoundError } from '../errors.js'
import type { DatabaseUser, GrantLevel, UserChange, UserDatabaseAccess, UserStep } from '../types.js'
import { hiddenPassword, shownSql, step } from '../users.js'
import { select, withConnection, type Client } from './client.js'

type AccountRow = {
    name: string
    host: string
}

const systemAccounts = new Set(['mariadb.sys', 'mysql', 'PUBLIC', ''])

const presets: Record<GrantLevel, string[]> = {
    read: ['SELECT'],
    write: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    full: ['ALL PRIVILEGES'],
}

const grantPattern = /^GRANT (.+?) ON (\*|`(?:[^`]|``)+`)\.(\*|`(?:[^`]|``)+`) TO /

const unquoted = (name: string): string => name.slice(1, -1).replaceAll('``', '`')

const databaseOf = (name: string): string => name === '*' ? '*' : unquoted(name).replace(/\\([_%\\])/g, '$1')

const grantTarget = (database: string): string => `${quoteIdentifier(database.replace(/[_%\\]/g, '\\$&'))}.*`

const account = (name: string, host: string | null): string => `${escape(name)}@${escape(host ?? '%')}`

const nativeHash = (password: string): string => `*${createHash('sha1')
    .update(createHash('sha1').update(password, 'utf8').digest()).digest('hex').toUpperCase()}`

const maskSecrets = (line: string): string => line
    .replace(/IDENTIFIED BY PASSWORD '[^']*'/gi, `IDENTIFIED BY PASSWORD '${hiddenPassword}'`)
    .replace(/(USING|AS) '[^']*'/gi, `$1 '${hiddenPassword}'`)

const levelOf = (privileges: string[]): GrantLevel | 'custom' => {
    const sorted = [...privileges].sort().join(',')
    const match = (Object.keys(presets) as GrantLevel[]).find((key) => [...presets[key]].sort().join(',') === sorted)

    return match ?? 'custom'
}

export const accessOf = (grants: string[]): {
    databases: UserDatabaseAccess[]
    superuser: boolean
} => {
    const databases = new Map<string, Set<string>>()
    let superuser = false

    for (const line of grants) {
        const match = grantPattern.exec(line)

        if (match === null) {
            continue
        }

        const privileges = match[1].replace(/ WITH GRANT OPTION$/, '')
        const database = databaseOf(match[2])
        const tableLevel = match[3] !== '*'

        if (database === '*' && privileges === 'ALL PRIVILEGES') {
            superuser = true
        }

        if (database === '*' && privileges === 'USAGE') {
            continue
        }

        const set = databases.get(database) ?? new Set<string>()

        if (tableLevel || privileges.includes('(')) {
            set.add(`${privileges} on ${tableLevel ? unquoted(match[3]) : 'some columns'}`)
        } else {
            privileges.split(', ').forEach((item) => set.add(item))
        }

        databases.set(database, set)
    }

    return {
        superuser,
        databases: [...databases.entries()].map(([database, set]) => {
            const privileges = [...set]

            return {
                database,
                level: privileges.some((item) => item.includes(' on ')) ? 'custom' : levelOf(privileges),
                privileges,
            }
        }).sort((a, b) => a.database.localeCompare(b.database)),
    }
}

const accounts = async (client: Client): Promise<AccountRow[]> => {
    try {
        return await select<AccountRow>(client, `
            SELECT User AS name, Host AS host FROM mysql.user WHERE is_role = 'N' ORDER BY User, Host
        `)
    } catch {
        return await select<AccountRow>(client, 'SELECT User AS name, Host AS host FROM mysql.user ORDER BY User, Host')
    }
}

const currentAccount = async (client: Client): Promise<string> => {
    const [row] = await select<{
        me: string
    }>(client, 'SELECT CURRENT_USER() AS me')

    return row.me
}

const grantsOf = async (client: Client, name: string, host: string): Promise<string[]> => (await select<
    Record<string, string>
>(client, 'SHOW GRANTS FOR ?@?', [name, host])).map((row) => Object.values(row)[0])

export const listUsers = async (client: Client): Promise<DatabaseUser[]> => {
    const me = await currentAccount(client)
    const rows = (await accounts(client)).filter((row) => ! systemAccounts.has(row.name))

    return Promise.all(rows.map(async (row) => {
        const grants = await grantsOf(client, row.name, row.host)
        const access = accessOf(grants)

        return {
            name: row.name,
            host: row.host,
            login: true,
            superuser: access.superuser,
            attributes: [],
            own: `${row.name}@${row.host}` === me,
            databases: access.databases,
            grants: grants.map(maskSecrets),
        }
    }))
}

const grantSteps = (target: string, database: string, level: GrantLevel | 'none', current: UserDatabaseAccess[]):
    UserStep[] => {
    const steps: UserStep[] = []

    if (current.some((item) => item.database === database)) {
        steps.push(step(`REVOKE ALL PRIVILEGES ON ${grantTarget(database)} FROM ${target}`))
    }

    if (level !== 'none') {
        steps.push(step(`GRANT ${presets[level].join(', ')} ON ${grantTarget(database)} TO ${target}`))
    }

    return steps
}

const planSteps = async (client: Client, change: UserChange): Promise<UserStep[]> => {
    const target = account(change.name, change.host)
    const users = await listUsers(client)
    const existing = users.find((user) => user.name === change.name && user.host === change.host)

    if (change.action === 'create') {
        if (existing !== undefined) {
            throw new InvalidRequestError(`User ${change.name}@${change.host ?? '%'} already exists`)
        }

        const hash = nativeHash(change.password)

        return [
            step(`CREATE USER ${target} IDENTIFIED BY PASSWORD ${escape(hash)}`,
                `CREATE USER ${target} IDENTIFIED BY PASSWORD '${hiddenPassword}'`),
            ...change.database === null || change.level === null
                ? []
                : grantSteps(target, change.database, change.level, []),
        ]
    }

    if (existing === undefined) {
        throw new NotFoundError(`User ${change.name}@${change.host ?? '%'} does not exist`)
    }

    if (existing.own) {
        throw new InvalidRequestError('Strata connects as this user; change it outside Strata')
    }

    switch (change.action) {
        case 'password':
            return [step(`ALTER USER ${target} IDENTIFIED BY PASSWORD ${escape(nativeHash(change.password))}`,
                `ALTER USER ${target} IDENTIFIED BY PASSWORD '${hiddenPassword}'`)]
        case 'grant': {
            const steps = grantSteps(target, change.database, change.level, existing.databases)

            if (steps.length === 0) {
                throw new InvalidRequestError('The user has no access to this database')
            }

            return steps
        }

        case 'drop':
            return [step(`DROP USER ${target}`)]
    }
}

export const changeUser = async (client: Client, change: UserChange, run: boolean): Promise<string> => {
    const steps = await planSteps(client, change)

    if (run) {
        await withConnection(client, async (connection) => {
            for (const item of steps) {
                await connection.query(item.sql)
            }
        })
    }

    return shownSql(steps)
}
