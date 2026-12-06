import type { EngineKind } from '../config.js'
import type { Column, ForeignKey, Index } from '../drivers/types.js'
import type { QueryShape } from './shape.js'

export type TableStats = {
    name: string
    rows: number
    columns: Column[]
    indexes: Index[]
}

export type Access = 'table-scan' | 'index-scan' | 'lookup'

export type ExplainRow = {
    id: number | null
    selectType: string
    table: string | null
    type: string | null
    possibleKeys: string | null
    key: string | null
    keyLength: string | null
    ref: string | null
    rows: number | null
    filtered: number | null
    extra: string
    actualRows: number | null
    actualFiltered: number | null
    access: Access | null
    sorts: boolean
    temporary: boolean
    rescans: boolean
    dependent: boolean
}

export type AnalyzeSummary = {
    durationMs: number
    resultRows: number
    examinedRows: number
}

export type Suggestion = {
    table: string
    columns: string[]
    indexName: string
    sql: string
    estimatedBytes: number | null
    description: string
}

export type Severity = 'high' | 'medium' | 'low' | 'info'

export type Finding = {
    rule: string
    severity: Severity
    table: string | null
    title: string
    detail: string
    suggestion: Suggestion | null
    rewrite: string | null
    rewrittenSql: string | null
}

export type AdvisorContext = {
    engine: EngineKind
    sql: string
    shape: QueryShape
    explain: ExplainRow[]
    analyze: AnalyzeSummary | null
    tables: Map<string, TableStats>
    foreignKeys: ForeignKey[]
    fullScanThreshold: number
}

export type AdvisorReport = {
    headline: string | null
    explain: ExplainRow[]
    analyze: AnalyzeSummary | null
    findings: Finding[]
    parsed: boolean
}
