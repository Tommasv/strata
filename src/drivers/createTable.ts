import { InvalidRequestError } from './errors.js'
import type { CreateTableRequest } from './types.js'

export const checkCreateTable = (request: CreateTableRequest): CreateTableRequest => {
    const name = request.name.trim()
    const columns = request.columns.map((column) => ({
        ...column,
        name: column.name.trim(),
        after: null,
    }))
    const names = columns.map((column) => column.name.toLowerCase())

    if (name === '') {
        throw new InvalidRequestError('Enter a table name')
    }

    if (columns.length === 0) {
        throw new InvalidRequestError('Add at least one column')
    }

    if (names.some((column) => column === '')) {
        throw new InvalidRequestError('Every column needs a name')
    }

    if (new Set(names).size !== names.length) {
        throw new InvalidRequestError('Column names must be unique')
    }

    if (request.primaryKey.some((column) => ! columns.some((item) => item.name === column))) {
        throw new InvalidRequestError('The primary key uses an unknown column')
    }

    const incremented = columns.filter((column) => column.autoIncrement)

    if (incremented.length > 1) {
        throw new InvalidRequestError('Only one column can increment automatically')
    }

    if (incremented.length === 1 && ! request.primaryKey.includes(incremented[0].name)) {
        throw new InvalidRequestError('The auto increment column must be in the primary key')
    }

    return {
        name,
        columns,
        primaryKey: request.primaryKey,
    }
}
