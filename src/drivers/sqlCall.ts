export const sqlFunctions = ['now', 'currentDate', 'currentTime'] as const

export type SqlFunction = typeof sqlFunctions[number]

export class SqlCall {
    constructor(readonly name: SqlFunction) {}
}

export const isSqlFunction = (name: unknown): name is SqlFunction => sqlFunctions.includes(name as SqlFunction)

export const boundValues = (values: unknown[]): unknown[] => values.filter((value) => ! (value instanceof SqlCall))

export const valueSlot = (value: unknown, calls: Record<SqlFunction, string>, placeholder: () => string): string =>
    value instanceof SqlCall ? calls[value.name] : placeholder()
