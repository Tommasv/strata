import type pg from 'pg'
import { InvalidRequestError } from '../errors.js'
import { planObjectChange, triggerTiming } from '../objects.js'
import type { DbObject, ObjectChange, ObjectKind, ObjectList, ObjectPlan } from '../types.js'
import { inTransaction, select, serverVersion, singleStatement, withConnection, type PgClient,
    type PoolClient } from './client.js'
import { defaultSchema, qualify, quote } from './sql.js'

export const postgresObjectKinds: ObjectKind[] = ['view', 'trigger', 'function', 'procedure']

const userSchema = 'n.nspname !~ \'^pg_\' AND n.nspname <> \'information_schema\''

const notFromExtension = (oid: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = ${oid} `
    + 'AND d.deptype = \'e\')'

const shown = (schema: string, name: string): string => schema === defaultSchema ? name : `${schema}.${name}`

const readObjects = async (pool: pg.Pool | PoolClient): Promise<DbObject[]> => {
    const views = await select<{
        schema: string
        name: string
        materialized: boolean
        body: string
    }>(pool, `
        SELECT n.nspname AS schema, c.relname AS name, c.relkind = 'm' AS materialized,
            pg_get_viewdef(c.oid, true) AS body
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND ${userSchema} AND ${notFromExtension('c.oid')}
    `)
    const routines = await select<{
        schema: string
        name: string
        procedure: boolean
        args: string
        result: string | null
        sql: string
    }>(pool, `
        SELECT n.nspname AS schema, p.proname AS name, p.prokind = 'p' AS procedure,
            pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result,
            pg_get_functiondef(p.oid) AS sql
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p') AND ${userSchema} AND ${notFromExtension('p.oid')}
    `)
    const triggers = await select<{
        schema: string
        table: string
        name: string
        sql: string
    }>(pool, `
        SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name, pg_get_triggerdef(t.oid, true) AS sql
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND ${userSchema} AND ${notFromExtension('t.oid')}
    `)
    const objects: DbObject[] = [
        ...views.map((view) => {
            const target = qualify({
                schema: view.schema,
                table: view.name,
            })
            const keyword = view.materialized ? 'MATERIALIZED VIEW' : 'VIEW'

            return {
                kind: 'view' as const,
                key: `${view.schema}.${view.name}`,
                name: shown(view.schema, view.name),
                schema: view.schema,
                table: null,
                detail: view.materialized ? 'materialized' : '',
                sql: `CREATE ${keyword} ${target} AS\n${view.body.trim().replace(/;$/, '')}`,
                hiddenBecause: null,
                dropSql: `DROP ${keyword} ${target}`,
            }
        }),
        ...routines.map((routine) => {
            const kind = routine.procedure ? 'procedure' as const : 'function' as const
            const target = `${qualify({
                schema: routine.schema,
                table: routine.name,
            })}(${routine.args})`

            return {
                kind,
                key: `${routine.schema}.${routine.name}(${routine.args})`,
                name: shown(routine.schema, routine.name),
                schema: routine.schema,
                table: null,
                detail: `(${routine.args})${routine.procedure ? '' : ` returns ${routine.result ?? 'void'}`}`,
                sql: routine.sql.trim(),
                hiddenBecause: null,
                dropSql: `DROP ${kind.toUpperCase()} ${target}`,
            }
        }),
        ...triggers.map((trigger) => ({
            kind: 'trigger' as const,
            key: `${trigger.schema}.${trigger.table}.${trigger.name}`,
            name: trigger.name,
            schema: trigger.schema,
            table: shown(trigger.schema, trigger.table),
            detail: triggerTiming(trigger.sql),
            sql: trigger.sql,
            hiddenBecause: null,
            dropSql: `DROP TRIGGER ${quote(trigger.name)} ON ${qualify({
                schema: trigger.schema,
                table: trigger.table,
            })}`,
        })),
    ]

    return objects.sort((left, right) => left.name.localeCompare(right.name))
}

export const listObjects = async (client: PgClient, database: string): Promise<ObjectList> => ({
    objects: await readObjects(client.pool(database)),
    notes: [],
})

export const planChange = async (client: PgClient, objects: DbObject[], change: ObjectChange): Promise<ObjectPlan> =>
    planObjectChange(objects, change, {
        dialect: 'postgres',
        kinds: postgresObjectKinds,
        replaceable: ['view', 'function', 'procedure', ...change.action === 'replace' && change.kind === 'trigger'
            && await serverVersion(client) >= 140000 ? ['trigger' as const] : []],
    })

const definitions = async (connection: PoolClient, kind: ObjectKind): Promise<Map<string, string | null>> =>
    new Map((await readObjects(connection)).filter((item) => item.kind === kind).map((item) => [item.key, item.sql]))

const run = async (connection: PoolClient, statement: string): Promise<void> => {
    await connection.query({
        text: statement,
        ...singleStatement,
    })
}

const notInPlace = new Set(['42P16', '42P13'])

export const runObjectPlan = async (client: PgClient, database: string, plan: ObjectPlan): Promise<void> =>
    withConnection(client, database, (connection) => inTransaction(connection, 'BEGIN', async () => {
        if (plan.kind === null || plan.replaced === null) {
            for (const statement of plan.statements) {
                await run(connection, statement)
            }

            return
        }

        const before = await definitions(connection, plan.kind)

        await connection.query('SAVEPOINT strata_object')

        try {
            await run(connection, plan.statements[0])
        } catch (error) {
            if (plan.fallback === null || ! notInPlace.has((error as {
                code?: string
            }).code ?? '')) {
                throw error
            }

            await connection.query('ROLLBACK TO SAVEPOINT strata_object')

            for (const statement of plan.fallback) {
                await run(connection, statement)
            }

            return
        }

        const after = await definitions(connection, plan.kind)
        const overwritten = [...before].find(([key, sql]) => key !== plan.key && after.get(key) !== sql)

        if (overwritten !== undefined) {
            throw new InvalidRequestError(`${overwritten[0].replace(/^public\./, '')} already exists; give the new `
                + `${plan.kind} other arguments or delete the existing one first`)
        }

        if ([...after.keys()].some((key) => ! before.has(key))) {
            await run(connection, plan.replaced)
        }
    }))
