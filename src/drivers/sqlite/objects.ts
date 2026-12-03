import { triggerTiming } from '../objects.js'
import type { DbObject, ObjectKind, ObjectPlan } from '../types.js'
import { all, type SqliteClient } from './client.js'
import { quote } from './sql.js'
import { runStatements } from './tables.js'

export const sqliteObjectKinds: ObjectKind[] = ['view', 'trigger']

export const listObjects = (client: SqliteClient, database: string): DbObject[] => all<{
    type: 'view' | 'trigger'
    name: string
    table: string
    sql: string
}>(client.read(database), `
    SELECT type, name, tbl_name AS "table", sql FROM sqlite_schema
    WHERE type IN ('view', 'trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
    ORDER BY name
`).map((row) => ({
    kind: row.type,
    key: row.name,
    name: row.name,
    schema: null,
    table: row.type === 'trigger' ? row.table : null,
    detail: row.type === 'trigger' ? triggerTiming(row.sql) : '',
    sql: row.sql,
    dropSql: `DROP ${row.type.toUpperCase()} ${quote(row.name)}`,
}))

export const runObjectPlan = (client: SqliteClient, database: string, plan: ObjectPlan): void =>
    runStatements(client, database, plan.statements)
