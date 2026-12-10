import { InvalidRequestError } from './errors.js'
import type { Column, TableSummary } from './types.js'

export type ReplaceRequest = {
    term: string
    replacement: string
    tables: string[] | null
}

export type ReplaceColumn = {
    table: string
    column: string
    rows: number
    serialized: number
    changed: number | null
}

export type ReplacePlan = {
    columns: ReplaceColumn[]
    statements: string[]
    errors: Array<{
        table: string
        error: string
    }>
}

export type ReplaceDialect = {
    table: (table: TableSummary) => string
    column: (name: string) => string
    contains: (column: string, term: string) => string
    serialized: (column: string) => string
    replace: (column: string, term: string, replacement: string) => string
}

export type ReplaceTarget = {
    table: TableSummary
    columns: Column[]
}

const replaceableTypes = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'])

export const replaceRequest = (body: Partial<Record<keyof ReplaceRequest, unknown>>): ReplaceRequest => {
    const term = String(body.term ?? '')

    if (term === '') {
        throw new InvalidRequestError('Enter the text to replace')
    }

    const replacement = String(body.replacement ?? '')

    if (replacement === term) {
        throw new InvalidRequestError('The new text is the same as the old one')
    }

    if (body.tables !== null && body.tables !== undefined && ! Array.isArray(body.tables)) {
        throw new InvalidRequestError('tables must be a list of table names')
    }

    return {
        term,
        replacement,
        tables: Array.isArray(body.tables) ? body.tables.map(String) : null,
    }
}

export const replaceTargets = (
    tables: TableSummary[],
    columns: Map<string, Column[]>,
    chosen: string[] | null,
): ReplaceTarget[] => {
    const known = tables.filter((table) => table.type === 'table')
    const missing = (chosen ?? []).filter((name) => ! known.some((table) => table.name === name))

    if (missing.length > 0) {
        throw new InvalidRequestError(`Unknown tables: ${missing.join(', ')}`)
    }

    return known
        .filter((table) => chosen === null || chosen.includes(table.name))
        .map((table) => ({
            table,
            columns: (columns.get(table.name) ?? [])
                .filter((column) => replaceableTypes.has(column.dataType) && ! column.generated),
        }))
        .filter((target) => target.columns.length > 0)
}

export const countSql = (dialect: ReplaceDialect, target: ReplaceTarget, term: string): string => {
    const parts = target.columns.flatMap((column, index) => {
        const name = dialect.column(column.name)
        const contains = dialect.contains(name, term)

        return [
            `SUM(CASE WHEN ${contains} THEN 1 ELSE 0 END) AS m${index}`,
            `SUM(CASE WHEN ${contains} AND (${dialect.serialized(name)}) THEN 1 ELSE 0 END) AS s${index}`,
        ]
    })

    return `SELECT ${parts.join(', ')} FROM ${dialect.table(target.table)}`
}

export const updateSql = (dialect: ReplaceDialect, table: TableSummary, column: string, request: ReplaceRequest):
    string => {
    const name = dialect.column(column)

    return `UPDATE ${dialect.table(table)} SET ${name} = ${dialect.replace(name, request.term, request.replacement)} `
        + `WHERE ${dialect.contains(name, request.term)} AND NOT (${dialect.serialized(name)})`
}

export const planReplace = async (
    dialect: ReplaceDialect,
    targets: ReplaceTarget[],
    request: ReplaceRequest,
    count: (sql: string) => Promise<Record<string, unknown>>,
): Promise<ReplacePlan> => {
    const plan: ReplacePlan = {
        columns: [],
        statements: [],
        errors: [],
    }

    for (const target of targets) {
        try {
            const row = await count(countSql(dialect, target, request.term))

            target.columns.forEach((column, index) => {
                const rows = Number(row[`m${index}`] ?? 0)

                if (rows === 0) {
                    return
                }

                const serialized = Number(row[`s${index}`] ?? 0)

                plan.columns.push({
                    table: target.table.name,
                    column: column.name,
                    rows: rows - serialized,
                    serialized,
                    changed: null,
                })

                if (rows > serialized) {
                    plan.statements.push(updateSql(dialect, target.table, column.name, request))
                }
            })
        } catch (error) {
            plan.errors.push({
                table: target.table.name,
                error: (error as Error).message,
            })
        }
    }

    return plan
}

export const runReplacePlan = async (
    plan: ReplacePlan,
    execute: (statements: string[]) => Promise<number[]>,
): Promise<ReplacePlan> => {
    if (plan.errors.length > 0) {
        throw new InvalidRequestError(`Counting the matches failed in ${plan.errors.map((item) => item.table)
            .join(', ')}; nothing was changed`)
    }

    const changed = await execute(plan.statements)
    const changing = plan.columns.filter((column) => column.rows > 0)

    return {
        ...plan,
        columns: plan.columns.map((column) => ({
            ...column,
            changed: column.rows > 0 ? changed[changing.indexOf(column)] ?? 0 : 0,
        })),
    }
}
