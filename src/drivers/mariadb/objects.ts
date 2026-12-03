import { qualified } from '../../sql.js'
import type { DbObject, ObjectKind, ObjectPlan } from '../types.js'
import { select, useDatabase, withConnection, type Client } from './client.js'
import { showCreate } from './snapshots.js'

type ObjectRow = {
    kind: ObjectKind
    name: string
    tableName: string | null
    detail: string | null
}

export const mariadbObjectKinds: ObjectKind[] = ['view', 'trigger', 'procedure', 'function', 'event']

export const listObjects = async (client: Client, database: string): Promise<DbObject[]> =>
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
            const definition = await showCreate(connection, row.kind, database, row.name)

            objects.push({
                kind: row.kind,
                key: row.name,
                name: row.name,
                schema: null,
                table: row.tableName,
                detail: row.detail ?? '',
                sql: definition.sql,
                dropSql: `DROP ${row.kind.toUpperCase()} ${qualified(database, row.name)}`,
            })
        }

        return objects.sort((left, right) => left.name.localeCompare(right.name))
    })

export const runObjectPlan = async (client: Client, database: string, plan: ObjectPlan): Promise<void> =>
    withConnection(client, async (connection) => {
        await useDatabase(connection, database)

        const [first, ...rest] = plan.statements

        await connection.query(first)

        try {
            for (const statement of rest) {
                await connection.query(statement)
            }
        } catch (error) {
            if (plan.restore !== null) {
                await connection.query(plan.restore)
            }

            throw error
        }
    })
