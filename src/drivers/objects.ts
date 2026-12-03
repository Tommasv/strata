import { InvalidRequestError, NotFoundError } from './errors.js'
import type { DbObject, ObjectChange, ObjectKind, ObjectPlan } from './types.js'

const createPattern = new RegExp('^create\\s+(?:or\\s+replace\\s+)?(?:(?:algorithm\\s*=\\s*\\w+|definer\\s*=\\s*\\S+'
    + '|sql\\s+security\\s+\\w+|temp(?:orary)?|materialized|recursive|constraint|aggregate)\\s+)*'
    + '(view|trigger|procedure|function|event)\\b', 'i')

export const objectKindOf = (sql: string): ObjectKind | null => {
    const match = createPattern.exec(sql.trim())

    return match === null ? null : match[1].toLowerCase() as ObjectKind
}

const definition = (kind: ObjectKind, sql: string): string => {
    const statement = sql.trim().replace(/;\s*$/, '')

    if (objectKindOf(statement) !== kind) {
        throw new InvalidRequestError(`Write a single CREATE ${kind.toUpperCase()} statement`)
    }

    return statement
}

export const triggerTiming = (sql: string): string => {
    const match = /\b(BEFORE|AFTER|INSTEAD OF)\s+(.+?)\s+ON\s/is.exec(sql)

    return match === null ? '' : `${match[1].toUpperCase()} ${match[2].replace(/\s+/g, ' ').toUpperCase()}`
}

const plan = (statements: string[], destructive: boolean, restore: string | null): ObjectPlan => ({
    sql: statements.map((statement) => `${statement};`).join('\n'),
    statements,
    destructive,
    restore,
})

export const planObjectChange = (objects: DbObject[], change: ObjectChange, kinds: ObjectKind[]): ObjectPlan => {
    if (! kinds.includes(change.kind)) {
        throw new InvalidRequestError(`This database has no ${change.kind}s`)
    }

    if (change.action === 'create') {
        return plan([definition(change.kind, change.sql)], false, null)
    }

    const current = objects.find((item) => item.kind === change.kind && item.key === change.key)

    if (current === undefined) {
        throw new NotFoundError(`${change.kind} ${change.key} does not exist`)
    }

    return change.action === 'drop'
        ? plan([current.dropSql], true, null)
        : plan([current.dropSql, definition(change.kind, change.sql)], false, current.sql)
}
