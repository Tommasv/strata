import { ConflictError, InvalidRequestError } from './errors.js'
import type { TableStructure } from './types.js'

export const changedColumns = (structure: TableStructure, values: Record<string, unknown> | null): string[] => {
    if (structure.table.type !== 'table') {
        throw new InvalidRequestError(`${structure.table.name} is not a table; its rows cannot be changed`)
    }

    if (values === null) {
        return []
    }

    const names = Object.keys(values)

    if (names.length === 0) {
        throw new InvalidRequestError('Nothing to update')
    }

    return names
}

export const assertMatched = (matched: number, expected: number): void => {
    if (matched !== expected) {
        throw new ConflictError(`${matched} ${matched === 1 ? 'row matches' : 'rows match'} the filters now, `
            + `the preview showed ${expected}; nothing was changed. Review the preview again.`)
    }
}
