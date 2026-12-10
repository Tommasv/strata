import { InvalidRequestError } from './errors.js'
import type { Column, TableStructure } from './types.js'

export const copyTarget = (table: TableStructure, name: string, elsewhere = false): string => {
    const target = name.trim()

    if (table.table.type === 'view') {
        throw new InvalidRequestError('Views cannot be copied, only tables')
    }

    if (target === '' || (target === table.table.name && ! elsewhere)) {
        throw new InvalidRequestError('Choose a new name for the copy')
    }

    return target
}

export const copiedColumns = (table: TableStructure, quote: (name: string) => string): string => table.columns
    .filter((column: Column) => ! column.generated || column.extra.startsWith('identity'))
    .map((column) => quote(column.name))
    .join(', ')

export const assertSameDatabase = (database: string, target: string | undefined): void => {
    if (target !== undefined && target !== database) {
        throw new InvalidRequestError('Copying a table into another database works only on MariaDB and MySQL')
    }
}
