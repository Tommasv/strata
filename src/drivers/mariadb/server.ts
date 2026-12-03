import { mariadbMetrics, numeric } from '../serverStatus.js'
import type { ServerStatus, ServerVariable } from '../types.js'
import { select, type Client } from './client.js'
import { groupStatus, groupVariables, variableSource } from './serverGroups.js'

type Pair = {
    name: string
    value: string | null
}

const shown = async (client: Client, sql: string): Promise<Pair[]> => (await select<{
    Variable_name: string
    Value: string | null
}>(client, sql)).map((row) => ({
    name: row.Variable_name,
    value: row.Value,
}))

const toVariables = (items: Array<{
    name: string
    value: string
    description: string | null
    origin: string | null
    defaultValue: string | null
}>): ServerVariable[] => groupVariables(items).map((item) => ({
    name: item.name,
    value: item.value,
    category: item.group,
    description: item.description,
    ...variableSource(item.origin),
    defaultValue: item.defaultValue,
}))

export const serverVariables = async (client: Client): Promise<ServerVariable[]> => {
    try {
        return toVariables((await select<{
            name: string
            value: string | null
            description: string | null
            origin: string | null
            defaultValue: string | null
        }>(client, `
            SELECT LOWER(VARIABLE_NAME) AS name, GLOBAL_VALUE AS value, VARIABLE_COMMENT AS description,
                GLOBAL_VALUE_ORIGIN AS origin, DEFAULT_VALUE AS defaultValue
            FROM information_schema.SYSTEM_VARIABLES
            WHERE VARIABLE_SCOPE <> 'SESSION ONLY'
        `)).map((row) => ({
            name: row.name,
            value: row.value ?? '',
            description: row.description === '' ? null : row.description,
            origin: row.origin,
            defaultValue: row.defaultValue,
        })))
    } catch {
        return toVariables((await shown(client, 'SHOW GLOBAL VARIABLES')).map((row) => ({
            name: row.name,
            value: row.value ?? '',
            description: null,
            origin: null,
            defaultValue: null,
        })))
    }
}

export const serverStatus = async (client: Client): Promise<ServerStatus> => {
    const [status, variables] = await Promise.all([
        shown(client, 'SHOW GLOBAL STATUS'),
        shown(client, `SHOW GLOBAL VARIABLES WHERE Variable_name IN
            ('max_connections', 'long_query_time', 'innodb_buffer_pool_size')`),
    ])

    return {
        metrics: mariadbMetrics(numeric(status), numeric(variables)),
        values: groupStatus(status.map((row) => ({
            name: row.name,
            value: row.value ?? '',
        }))),
    }
}
