import { qualified } from '../../sql.js'
import { assertMaintenance } from '../maintenance.js'
import type { MaintenanceAction, MaintenanceResult, TableStructure } from '../types.js'
import { select, type Client } from './client.js'

export const mariadbMaintenance: MaintenanceAction[] = ['check', 'analyze', 'optimize', 'repair']

const levels: Record<string, MaintenanceResult['messages'][number]['level']> = {
    status: 'info',
    note: 'info',
    info: 'info',
    warning: 'warning',
    error: 'error',
}

export const runMaintenance = async (
    client: Client,
    database: string,
    structure: TableStructure,
    action: MaintenanceAction,
): Promise<MaintenanceResult> => {
    assertMaintenance(mariadbMaintenance, action)

    const sql = `${action.toUpperCase()} TABLE ${qualified(database, structure.table.name)}`
    const rows = await select<{
        Msg_type: string
        Msg_text: string
    }>(client, sql)

    return {
        sql,
        messages: rows.map((row) => ({
            level: levels[row.Msg_type.toLowerCase()] ?? 'info',
            text: row.Msg_text,
        })),
    }
}

export const storageEngines = async (client: Client): Promise<string[]> => (await select<{
    name: string
}>(client, 'SELECT ENGINE AS name FROM information_schema.ENGINES WHERE SUPPORT IN (\'YES\', \'DEFAULT\') '
    + 'ORDER BY SUPPORT = \'DEFAULT\' DESC, ENGINE')).map((row) => row.name)
