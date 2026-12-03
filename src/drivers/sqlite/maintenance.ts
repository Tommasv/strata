import { assertMaintenance, finished } from '../maintenance.js'
import type { MaintenanceAction, MaintenanceResult, TableStructure } from '../types.js'
import { all, type SqliteClient } from './client.js'
import { quote } from './sql.js'

export const sqliteMaintenance: MaintenanceAction[] = ['check', 'analyze', 'vacuum']

export const runMaintenance = (
    client: SqliteClient,
    database: string,
    structure: TableStructure,
    action: MaintenanceAction,
): MaintenanceResult => {
    assertMaintenance(sqliteMaintenance, action)

    const table = quote(structure.table.name)
    const started = performance.now()

    if (action === 'check') {
        const sql = `PRAGMA integrity_check(${table})`
        const rows = all<{
            integrity_check: string
        }>(client.read(database), sql)

        return {
            sql,
            messages: rows.map((row) => ({
                level: row.integrity_check === 'ok' ? 'info' : 'error',
                text: row.integrity_check,
            })),
        }
    }

    const sql = action === 'analyze' ? `ANALYZE ${table}` : 'VACUUM'

    client.open(database).exec(sql)

    return finished(sql, started)
}
