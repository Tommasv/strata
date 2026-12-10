import type { PoolConnection } from 'mysql2/promise'
import { qualified } from '../../sql.js'
import { InvalidRequestError } from '../errors.js'
import { planObjectChange } from '../objects.js'
import type { DbObject, ObjectChange, ObjectKind, ObjectList, ObjectPlan } from '../types.js'
import { select, useDatabase, withConnection, type Client } from './client.js'
import { SnapshotError, showCreate } from './snapshots.js'

type ObjectRow = {
    kind: ObjectKind
    name: string
    tableName: string | null
    detail: string | null
}

type SqlError = Error & {
    errno?: number
    sqlMessage?: string
}

export const mariadbObjectKinds: ObjectKind[] = ['view', 'trigger', 'procedure', 'function', 'event']

const hiddenDefinitionErrors = new Set([1044, 1142, 1227, 1305, 1370])

const routineNote = 'MariaDB shows the body of a procedure or function only to its definer and to users who can '
    + 'read mysql.proc.'

const definitionOf = async (connection: PoolConnection, row: ObjectRow, database: string): Promise<{
    sql: string | null
    hiddenBecause: string | null
}> => {
    try {
        return {
            sql: (await showCreate(connection, row.kind, database, row.name)).sql,
            hiddenBecause: null,
        }
    } catch (error) {
        const failure = error as SqlError
        const routine = row.kind === 'procedure' || row.kind === 'function'

        if (! (error instanceof SnapshotError) && ! hiddenDefinitionErrors.has(failure.errno ?? 0)) {
            throw error
        }

        return {
            sql: null,
            hiddenBecause: row.kind === 'view'
                ? 'This user lacks the SHOW VIEW privilege, so MariaDB hides the definition.'
                : routine ? routineNote : failure.sqlMessage ?? failure.message,
        }
    }
}

type Grant = {
    privileges: string[]
    level: 'global' | 'schema' | 'table'
    table: string | null
}

const grantLine = /^GRANT\s+(.+?)\s+ON\s+(?:(?:TABLE|PROCEDURE|FUNCTION|PACKAGE(?:\s+BODY)?)\s+)?(\S+)\s+TO\s/i

const unquote = (name: string): string => name.startsWith('`') ? name.slice(1, -1).replaceAll('``', '`') : name

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const likePattern = (pattern: string): RegExp => {
    let source = ''

    for (let index = 0; index < pattern.length; index++) {
        const char = pattern[index]

        if (char === '\\' && index + 1 < pattern.length) {
            index++
            source += escapeRegExp(pattern[index])
            continue
        }

        source += char === '%' ? '.*' : char === '_' ? '.' : escapeRegExp(char)
    }

    return new RegExp(`^${source}$`)
}

const grantsOn = (line: string, database: string): Grant | null => {
    const match = grantLine.exec(line)

    if (match === null) {
        return null
    }

    const target = /^(`(?:[^`]|``)*`|[^.]+)\.(.+)$/.exec(match[2])
    const privileges = match[1].replace(/\([^)]*\)/g, '').split(',').map((item) => item.trim().toUpperCase())

    if (match[2] === '*.*') {
        return {
            privileges,
            level: 'global',
            table: null,
        }
    }

    if (target === null) {
        return null
    }

    const schema = unquote(target[1])

    if (target[2] === '*') {
        return likePattern(schema).test(database)
            ? {
                privileges,
                level: 'schema',
                table: null,
            }
            : null
    }

    return schema === database || (schema === 'mysql' && unquote(target[2]) === 'proc')
        ? {
            privileges,
            level: 'table',
            table: `${schema}.${unquote(target[2])}`,
        }
        : null
}

const privilegeNotes = async (connection: PoolConnection, database: string): Promise<string[]> => {
    const grants = (await select<Record<string, string>>(connection, 'SHOW GRANTS'))
        .map((row) => grantsOn(Object.values(row)[0] ?? '', database))
        .filter((grant) => grant !== null)
    const granted = (grant: Grant, privilege: string) => grant.privileges.includes(privilege)
        || grant.privileges.includes('ALL PRIVILEGES') || grant.privileges.includes('ALL')
    const has = (...privileges: string[]) => grants.some((grant) => grant.level !== 'table'
        && privileges.some((privilege) => granted(grant, privilege)))
    const readsProc = grants.some((grant) => granted(grant, 'SELECT') && (grant.level === 'global'
        || grant.table === 'mysql.proc'))
    const notes: string[] = []

    if (! has('TRIGGER')) {
        notes.push(grants.some((grant) => grant.level === 'table' && granted(grant, 'TRIGGER'))
            ? 'Some triggers may be missing: MariaDB lists only triggers on tables where this user has the '
                + 'TRIGGER privilege.'
            : 'Triggers are missing: MariaDB lists them only to users with the TRIGGER privilege.')
    }

    if (! has('EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE') && ! readsProc) {
        notes.push('Procedures and functions of other users are missing: MariaDB lists them only to users with '
            + 'the EXECUTE, CREATE ROUTINE or ALTER ROUTINE privilege.')
    }

    if (! has('EVENT')) {
        notes.push('Events are missing: MariaDB lists them only to users with the EVENT privilege.')
    }

    return notes
}

export const listObjects = async (client: Client, database: string): Promise<ObjectList> =>
    withConnection(client, async (connection) => {
        const rows = await select<ObjectRow>(connection, `
            SELECT 'view' AS kind, TABLE_NAME AS name, NULL AS tableName, NULL AS detail
            FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?
            UNION ALL
            SELECT 'trigger', TRIGGER_NAME, EVENT_OBJECT_TABLE, CONCAT(ACTION_TIMING, ' ', EVENT_MANIPULATION)
            FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?
            UNION ALL
            SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME, NULL,
                IF(ROUTINE_TYPE = 'FUNCTION', CONCAT('returns ', DTD_IDENTIFIER), NULL)
            FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')
            UNION ALL
            SELECT 'event', EVENT_NAME, NULL, CONCAT_WS(' · ', IF(EVENT_TYPE = 'RECURRING',
                CONCAT('every ', INTERVAL_VALUE, ' ', LOWER(INTERVAL_FIELD)), CONCAT('at ', EXECUTE_AT)),
                LOWER(STATUS))
            FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?
        `, [database, database, database, database])
        const objects: DbObject[] = []

        for (const row of rows) {
            objects.push({
                kind: row.kind,
                key: row.name,
                name: row.name,
                schema: null,
                table: row.tableName,
                detail: row.detail ?? '',
                ...await definitionOf(connection, row, database),
                dropSql: `DROP ${row.kind.toUpperCase()} ${qualified(database, row.name)}`,
            })
        }

        return {
            objects: objects.sort((left, right) => left.name.localeCompare(right.name)),
            notes: await privilegeNotes(connection, database),
        }
    })

export const planChange = (database: string, objects: DbObject[], change: ObjectChange): ObjectPlan =>
    planObjectChange(objects, change, {
        dialect: 'mariadb',
        kinds: mariadbObjectKinds,
        replaceable: mariadbObjectKinds,
        schema: database,
    })

const withHint = (error: unknown, statement: string): unknown => {
    const failure = error as SqlError

    if (failure.errno === 1227 && failure.sqlMessage !== undefined && /\bdefiner\s*=/i.test(statement)) {
        failure.sqlMessage += '. Remove the DEFINER clause to save it under your own user.'
    }

    return error
}

const messageOf = (error: unknown): string => (error as SqlError).sqlMessage ?? (error as Error).message

const runEach = async (connection: PoolConnection, statements: string[]): Promise<void> => {
    for (const statement of statements) {
        try {
            await connection.query(statement)
        } catch (error) {
            throw withHint(error, statement)
        }
    }
}

export const runObjectPlan = async (client: Client, database: string, plan: ObjectPlan): Promise<void> =>
    withConnection(client, async (connection) => {
        await useDatabase(connection, database)

        if (plan.restore === null) {
            return runEach(connection, plan.statements)
        }

        const [drop, ...rest] = plan.statements

        await connection.query(drop)

        try {
            await runEach(connection, rest)
        } catch (error) {
            try {
                await connection.query(plan.restore)
            } catch (failure) {
                throw new InvalidRequestError(`${messageOf(error)} Restoring the previous definition failed too `
                    + `(${messageOf(failure)}); it was:\n${plan.restore}`)
            }

            throw error
        }
    })
