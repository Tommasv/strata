import { InvalidRequestError } from './errors.js'
import type { MaintenanceAction, MaintenanceResult } from './types.js'

export const heavyMaintenance: MaintenanceAction[] = ['optimize', 'repair', 'vacuum', 'reindex']

export const assertMaintenance = (actions: MaintenanceAction[], action: MaintenanceAction): void => {
    if (! actions.includes(action)) {
        throw new InvalidRequestError(`${action.toUpperCase()} is not available for this database`)
    }
}

export const finished = (sql: string, started: number): MaintenanceResult => ({
    sql,
    messages: [
        {
            level: 'info',
            text: `Done in ${Math.max(1, Math.round(performance.now() - started))} ms`,
        },
    ],
})
