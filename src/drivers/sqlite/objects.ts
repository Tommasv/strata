import { planObjectChange, triggerTiming } from '../objects.js'
import type { DbObject, ObjectChange, ObjectKind, ObjectList, ObjectPlan } from '../types.js'
import { all, type SqliteClient } from './client.js'
import { quote } from './sql.js'

export const sqliteObjectKinds: ObjectKind[] = ['view', 'trigger']

export const listObjects = (client: SqliteClient, database: string): ObjectList => {
    const rows = all<{
        type: 'view' | 'trigger'
        name: string
        table: string
        sql: string
    }>(client.read(database), `
        SELECT type, name, tbl_name AS "table", sql FROM sqlite_schema
        WHERE type IN ('view', 'trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
        ORDER BY name
    `)

    return {
        objects: rows.map((row) => ({
            kind: row.type,
            key: row.name,
            name: row.name,
            schema: null,
            table: row.type === 'trigger' ? row.table : null,
            detail: row.type === 'trigger' ? triggerTiming(row.sql) : '',
            sql: row.sql,
            hiddenBecause: null,
            dropSql: `DROP ${row.type.toUpperCase()} ${quote(row.name)}`,
        })),
        notes: [],
    }
}

export const planChange = (objects: DbObject[], change: ObjectChange): ObjectPlan => planObjectChange(objects, change, {
    dialect: 'sqlite',
    kinds: sqliteObjectKinds,
    replaceable: [],
})

export const runObjectPlan = (client: SqliteClient, database: string, plan: ObjectPlan): void => {
    const connection = client.open(database)

    connection.transaction(() => {
        for (const statement of plan.statements) {
            connection.prepare(statement).run()
        }
    })()
}
