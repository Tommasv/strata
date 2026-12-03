import { assertMaintenance, finished } from '../maintenance.js'
import type { MaintenanceAction, MaintenanceResult, TableStructure } from '../types.js'
import { tableNameOf } from './browse.js'
import { withConnection, type PgClient } from './client.js'
import { qualify } from './sql.js'

export const postgresMaintenance: MaintenanceAction[] = ['analyze', 'vacuum', 'reindex']

export const runMaintenance = async (
    client: PgClient,
    database: string,
    structure: TableStructure,
    action: MaintenanceAction,
): Promise<MaintenanceResult> => {
    assertMaintenance(postgresMaintenance, action)

    const target = qualify(tableNameOf(structure.table))
    const sql = {
        analyze: `ANALYZE ${target}`,
        vacuum: `VACUUM (ANALYZE) ${target}`,
        reindex: `REINDEX TABLE ${target}`,
    }[action as 'analyze' | 'vacuum' | 'reindex']
    const started = performance.now()

    await withConnection(client, database, (connection) => connection.query(sql))

    return finished(sql, started)
}
