import type { AdviseRequest, Engine } from '../drivers/engine.js'
import { InvalidRequestError } from '../drivers/errors.js'
import type { QueryResult } from '../drivers/types.js'
import { parseStatement } from '../parse.js'
import { firstKeyword, isReadStatement, splitStatements } from '../sql.js'
import { dialectOf } from './rewrite.js'
import type { AdvisorReport } from './types.js'

export type Measurement = {
    durationMs: number
    runs: number
    resultRows: number
    examinedRows: number | null
}

export type Measured = {
    report: AdvisorReport
    measurement: Measurement | null
}

export type RewriteCheck = {
    original: {
        durationMs: number
        rows: number
    }
    rewrite: {
        durationMs: number
        rows: number
    }
    same: boolean | null
    sameOrder: boolean | null
    difference: {
        query: 'original' | 'rewrite'
        columns: string[]
        values: unknown[]
    } | null
}

const compareLimit = 100_000

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

export const measureQuery = async (
    engine: Engine,
    request: Omit<AdviseRequest, 'analyze'>,
    timeoutSeconds: number,
    fullScanThreshold: number,
): Promise<Measured> => {
    const durations: number[] = []
    let report: AdvisorReport | null = null
    const started = performance.now()

    while (durations.length < 3 && (durations.length === 0 || performance.now() - started < 2000)) {
        report = await engine.advise({
            ...request,
            analyze: true,
        }, timeoutSeconds, fullScanThreshold)

        if (report.analyze === null) {
            break
        }

        durations.push(report.analyze.durationMs)
    }

    const last = report as AdvisorReport

    return {
        report: last,
        measurement: last.analyze === null
            ? null
            : {
                durationMs: median(durations),
                runs: durations.length,
                resultRows: last.analyze.resultRows,
                examinedRows: engine.kind === 'sqlite' ? null : last.analyze.examinedRows,
            },
    }
}

export const isSingleSelect = (sql: string): boolean => {
    const keyword = firstKeyword(sql)

    return (keyword === 'SELECT' || keyword === 'WITH') && isReadStatement(sql) && splitStatements(sql).length === 1
}

const runSelect = async (engine: Engine, database: string, sql: string, timeoutSeconds: number, label: string):
    Promise<QueryResult> => {
    if (! isSingleSelect(sql)) {
        throw new InvalidRequestError(`The ${label} must be a single SELECT`)
    }

    const results = await engine.runBatch({
        database,
        sql,
        confirmed: false,
        confirmText: undefined,
    }, timeoutSeconds, compareLimit)

    if (results.length !== 1) {
        throw new InvalidRequestError(`The ${label} must be a single SELECT`)
    }

    if (results[0].error !== null) {
        throw new InvalidRequestError(`The ${label} failed: ${results[0].error}`)
    }

    return results[0]
}

const valuesOf = (result: QueryResult): unknown[][] => result.rows.map((row) => result.columns.map((column) =>
    row[column]))

const keyOf = (values: unknown[]): string => JSON.stringify(values.map((value) => value === null
    || typeof value === 'object' ? value : String(value)))

const firstMissing = (from: unknown[][], other: unknown[][]): unknown[] | null => {
    const counts = new Map<string, number>()

    for (const values of other) {
        counts.set(keyOf(values), (counts.get(keyOf(values)) ?? 0) + 1)
    }

    for (const values of from) {
        const left = counts.get(keyOf(values)) ?? 0

        if (left === 0) {
            return values
        }

        counts.set(keyOf(values), left - 1)
    }

    return null
}

export const checkRewrite = async (
    engine: Engine,
    database: string,
    original: string,
    rewrite: string,
    timeoutSeconds: number,
): Promise<RewriteCheck> => {
    const first = await runSelect(engine, database, original, timeoutSeconds, 'original query')
    const second = await runSelect(engine, database, rewrite, timeoutSeconds, 'rewritten query')
    const firstAgain = await runSelect(engine, database, original, timeoutSeconds, 'original query')
    const secondAgain = await runSelect(engine, database, rewrite, timeoutSeconds, 'rewritten query')
    const before = valuesOf(first)
    const after = valuesOf(second)
    const orderBy = parseStatement(original, dialectOf(engine.kind))?.orderby
    const ordered = Array.isArray(orderBy) && orderBy.length > 0
    const comparable = ! first.truncated && ! second.truncated
    const missing = comparable ? firstMissing(before, after) : null
    const extra = comparable && missing === null ? firstMissing(after, before) : null
    const same = comparable ? first.columns.length === second.columns.length && missing === null && extra === null
        : null

    return {
        original: {
            durationMs: Math.min(first.durationMs, firstAgain.durationMs),
            rows: first.rowCount,
        },
        rewrite: {
            durationMs: Math.min(second.durationMs, secondAgain.durationMs),
            rows: second.rowCount,
        },
        same,
        sameOrder: same === true && ordered ? before.every((values, index) => keyOf(values) === keyOf(after[index]))
            : null,
        difference: missing !== null
            ? {
                query: 'original',
                columns: first.columns,
                values: missing,
            }
            : extra !== null
                ? {
                    query: 'rewrite',
                    columns: second.columns,
                    values: extra,
                }
                : null,
    }
}
