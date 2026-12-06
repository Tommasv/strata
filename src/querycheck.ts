import { isSingleSelect, measureQuery } from './advisor/trial.js'
import type { Access, AdvisorReport } from './advisor/types.js'
import type { EngineKind } from './config.js'
import type { Engine } from './drivers/engine.js'
import { InvalidRequestError } from './drivers/errors.js'
import { normalizeQuery } from './drivers/mariadb/live.js'
import { normalizePostgresQuery } from './drivers/postgres/live.js'
import { splitStatements } from './sql.js'
import type { HistoryEntry } from './store.js'

export type QuerySource = 'favorite' | 'history' | 'given'

export type CheckQuery = {
    sql: string
    source: QuerySource
}

export type PlanStep = {
    table: string
    access: Access
}

export type QueryMeasurement = CheckQuery & {
    durationMs: number | null
    runs: number
    examinedRows: number | null
    resultRows: number | null
    plan: PlanStep[]
    error: string | null
}

export type Baseline = {
    createdAt: string
    queries: QueryMeasurement[]
}

export type Verdict = 'broken' | 'slower' | 'plan' | 'faster' | 'fixed' | 'failing' | 'same'

export type CheckOptions = {
    threshold: number
    minMs: number
}

export type CheckedQuery = CheckQuery & {
    before: QueryMeasurement
    after: QueryMeasurement
    verdict: Verdict
    ratio: number | null
    planChanges: string[]
    advice: {
        headline: string | null
        title: string
        indexSql: string | null
    } | null
}

export type CheckReport = CheckOptions & {
    baselineAt: string
    checkedAt: string
    regressions: number
    queries: CheckedQuery[]
}

export const regressionVerdicts: Verdict[] = ['broken', 'slower', 'plan']

export const defaultCheckOptions: CheckOptions = {
    threshold: 1.5,
    minMs: 5,
}

const maxCollected = 30

const maxGiven = 100

const accessRank: Record<Access, number> = {
    'lookup': 0,
    'index-scan': 1,
    'table-scan': 2,
}

const accessLabel: Record<Access, string> = {
    'lookup': 'index lookup',
    'index-scan': 'full index scan',
    'table-scan': 'full table scan',
}

const statementOf = (sql: string): string | null => {
    const statements = splitStatements(sql)

    return statements.length === 1 && isSingleSelect(statements[0]) ? statements[0].trim() : null
}

const hasPlaceholders = (sql: string): boolean => /(^|[\s(,=<>])(\?|\$\d+)($|[\s),])/
    .test(sql.replace(/'(?:[^'\\]|\\.)*'/g, '\'\''))

export const collectQueries = (history: HistoryEntry[], kind: EngineKind): CheckQuery[] => {
    const normalize = kind === 'postgres' ? normalizePostgresQuery : normalizeQuery
    const seen = new Set<string>()
    const queries: CheckQuery[] = []
    const ordered = [
        ...history.filter((entry) => entry.favorite),
        ...history.filter((entry) => ! entry.favorite),
    ]

    for (const entry of ordered) {
        const sql = entry.error === null ? statementOf(entry.sql) : null

        if (sql === null || hasPlaceholders(sql)) {
            continue
        }

        const pattern = normalize(sql).toLowerCase()

        if (seen.has(pattern)) {
            continue
        }

        seen.add(pattern)
        queries.push({
            sql,
            source: entry.favorite ? 'favorite' : 'history',
        })

        if (queries.length === maxCollected) {
            break
        }
    }

    return queries
}

export const givenQueries = (sources: string[]): CheckQuery[] => {
    const statements = sources.flatMap((source) => splitStatements(source)).map((sql) => sql.trim())
        .filter((sql) => sql !== '')

    if (statements.length === 0) {
        throw new InvalidRequestError('Give at least one SELECT to measure')
    }

    if (statements.length > maxGiven) {
        throw new InvalidRequestError(`Give at most ${maxGiven} queries`)
    }

    const refused = statements.find((sql) => ! isSingleSelect(sql) || hasPlaceholders(sql))

    if (refused !== undefined) {
        throw new InvalidRequestError(`Only SELECT queries without placeholders are measured: ${refused.slice(0, 200)}`)
    }

    return statements.map((sql) => ({
        sql,
        source: 'given',
    }))
}

const planOf = (report: AdvisorReport): PlanStep[] => report.explain
    .filter((row): row is typeof row & {
        table: string
        access: Access
    } => row.table !== null && row.access !== null)
    .map((row) => ({
        table: row.table,
        access: row.access,
    }))

export const measureSet = async (
    engine: Engine,
    database: string,
    queries: CheckQuery[],
    timeoutSeconds: number,
    fullScanThreshold: number,
): Promise<Array<{
    measurement: QueryMeasurement
    report: AdvisorReport | null
}>> => {
    const measured: Array<{
        measurement: QueryMeasurement
        report: AdvisorReport | null
    }> = []

    for (const query of queries) {
        try {
            const { report, measurement } = await measureQuery(engine, {
                database,
                sql: query.sql,
            }, timeoutSeconds, fullScanThreshold)
            measured.push({
                measurement: {
                    ...query,
                    durationMs: measurement?.durationMs ?? null,
                    runs: measurement?.runs ?? 0,
                    examinedRows: measurement?.examinedRows ?? null,
                    resultRows: measurement?.resultRows ?? null,
                    plan: planOf(report),
                    error: null,
                },
                report,
            })
        } catch (failure) {
            measured.push({
                measurement: {
                    ...query,
                    durationMs: null,
                    runs: 0,
                    examinedRows: null,
                    resultRows: null,
                    plan: [],
                    error: (failure as Error).message,
                },
                report: null,
            })
        }
    }

    return measured
}

const worstAccess = (plan: PlanStep[]): Map<string, Access> => {
    const worst = new Map<string, Access>()

    for (const step of plan) {
        const current = worst.get(step.table)

        if (current === undefined || accessRank[step.access] > accessRank[current]) {
            worst.set(step.table, step.access)
        }
    }

    return worst
}

export const planChanges = (before: PlanStep[], after: PlanStep[]): string[] => {
    const previous = worstAccess(before)

    return [...worstAccess(after)].filter(([table, access]) => {
        const earlier = previous.get(table)

        return access === 'table-scan' && earlier !== undefined && earlier !== 'table-scan'
    }).map(([table, access]) => `${table}: ${accessLabel[previous.get(table) as Access]} → ${accessLabel[access]}`)
}

export const verdictOf = (before: QueryMeasurement, after: QueryMeasurement, options: CheckOptions): {
    verdict: Verdict
    ratio: number | null
    planChanges: string[]
} => {
    const changes = planChanges(before.plan, after.plan)

    if (before.error !== null || after.error !== null) {
        return {
            verdict: before.error === null ? 'broken' : after.error === null ? 'fixed' : 'failing',
            ratio: null,
            planChanges: changes,
        }
    }

    const from = before.durationMs ?? 0
    const to = after.durationMs ?? 0
    const ratio = to / Math.max(from, 1)
    const verdict = (): Verdict => {
        if (to >= Math.max(from, 1) * options.threshold && to - from >= options.minMs) {
            return 'slower'
        }

        if (changes.length > 0) {
            return 'plan'
        }

        return from >= Math.max(to, 1) * options.threshold && from - to >= options.minMs ? 'faster' : 'same'
    }

    return {
        verdict: verdict(),
        ratio: Math.round(ratio * 100) / 100,
        planChanges: changes,
    }
}

const adviceOf = (report: AdvisorReport | null): CheckedQuery['advice'] => {
    const finding = report?.findings.find((item) => item.suggestion !== null) ?? report?.findings
        .find((item) => item.severity === 'high')

    return report === null || finding === undefined ? null : {
        headline: report.headline,
        title: finding.title,
        indexSql: finding.suggestion?.sql ?? null,
    }
}

export const compareSets = (
    baseline: Baseline,
    after: Array<{
        measurement: QueryMeasurement
        report: AdvisorReport | null
    }>,
    options: CheckOptions,
): CheckReport => {
    const queries = baseline.queries.map((before, index) => {
        const { measurement, report } = after[index]
        const result = verdictOf(before, measurement, options)

        return {
            sql: before.sql,
            source: before.source,
            before,
            after: measurement,
            ...result,
            advice: regressionVerdicts.includes(result.verdict) ? adviceOf(report) : null,
        }
    })
    const order: Verdict[] = ['broken', 'slower', 'plan', 'failing', 'fixed', 'faster', 'same']

    return {
        ...options,
        baselineAt: baseline.createdAt,
        checkedAt: new Date().toISOString(),
        regressions: queries.filter((query) => regressionVerdicts.includes(query.verdict)).length,
        queries: queries.sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict)
            || (b.ratio ?? 0) - (a.ratio ?? 0)),
    }
}

export const checkOptions = (threshold: unknown, minMs: unknown): CheckOptions => {
    const ratio = threshold === undefined || threshold === null ? defaultCheckOptions.threshold : Number(threshold)
    const milliseconds = minMs === undefined || minMs === null ? defaultCheckOptions.minMs : Number(minMs)

    if (! Number.isFinite(ratio) || ratio <= 1 || ! Number.isFinite(milliseconds) || milliseconds < 0) {
        throw new InvalidRequestError('The threshold must be a number above 1 and the minimum difference 0 ms or more')
    }

    return {
        threshold: ratio,
        minMs: milliseconds,
    }
}
