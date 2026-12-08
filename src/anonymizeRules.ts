import { randomUUID } from 'node:crypto'
import { parse } from 'yaml'
import {
    anonymizeRules,
    detectColumns,
    sampleKey,
    type AnonymizeRule,
    type ColumnName,
    type ColumnRule,
    type ColumnSamples,
    type ResolvedRules,
    type SourcedRule,
} from './drivers/anonymize.js'
import { InvalidRequestError } from './drivers/errors.js'
import type { Column } from './drivers/types.js'

export const keepRule = 'keep'

export type RulesFile = Map<string, Map<string, AnonymizeRule | typeof keepRule>>

export const rulesFileName = 'strata-anonymize.yaml'

const isRule = (value: unknown): value is AnonymizeRule | typeof keepRule => value === keepRule
    || anonymizeRules.includes(value as AnonymizeRule)

export const parseRulesFile = (text: string): RulesFile => {
    let document: unknown

    try {
        document = parse(text)
    } catch (error) {
        throw new InvalidRequestError(`The rules file is not valid YAML: ${(error as Error).message}`)
    }

    const tables = (document as {
        tables?: unknown
    } | null)?.tables

    if (tables === null || typeof tables !== 'object' || Array.isArray(tables)) {
        throw new InvalidRequestError('The rules file needs a tables: section with table: column: rule entries')
    }

    const result: RulesFile = new Map()

    for (const [table, columns] of Object.entries(tables as Record<string, unknown>)) {
        if (columns === null || typeof columns !== 'object' || Array.isArray(columns)) {
            throw new InvalidRequestError(`Table ${table} in the rules file needs column: rule entries`)
        }

        const entries = new Map<string, AnonymizeRule | typeof keepRule>()

        for (const [column, rule] of Object.entries(columns as Record<string, unknown>)) {
            if (! isRule(rule)) {
                throw new InvalidRequestError(`Unknown rule ${String(rule)} for ${table}.${column}; use one of `
                    + `${[...anonymizeRules, keepRule].join(', ')}`)
            }

            entries.set(column, rule)
        }

        result.set(table, entries)
    }

    return result
}

export const resolveRules = (
    columns: Map<string, Column[]>,
    samples: ColumnSamples,
    file: RulesFile | null,
): ResolvedRules => {
    const rules: SourcedRule[] = []
    const missing: ColumnRule[] = []
    const kept: ColumnName[] = []
    const fromFile = new Set<string>()

    for (const [table, entries] of file ?? []) {
        const known = new Set((columns.get(table) ?? []).filter((column) => ! column.generated)
            .map((column) => column.name))

        for (const [column, rule] of entries) {
            fromFile.add(sampleKey(table, column))

            if (rule === keepRule) {
                kept.push({
                    table,
                    column,
                })
                continue
            }

            if (! known.has(column)) {
                missing.push({
                    table,
                    column,
                    rule,
                })
                continue
            }

            rules.push({
                table,
                column,
                rule,
                source: 'file',
            })
        }
    }

    for (const item of detectColumns(columns, samples)) {
        if (! fromFile.has(sampleKey(item.table, item.column))) {
            rules.push({
                table: item.table,
                column: item.column,
                rule: item.rule,
                source: item.source,
            })
        }
    }

    return {
        rules,
        missing,
        kept,
    }
}

export const createRulesFileStore = () => {
    const files = new Map<string, {
        file: RulesFile
        expires: number
    }>()

    return {
        add: (text: string): string => {
            const file = parseRulesFile(text)
            const id = randomUUID()
            const now = Date.now()

            for (const [key, entry] of files) {
                if (entry.expires < now) {
                    files.delete(key)
                }
            }

            files.set(id, {
                file,
                expires: now + 3600000,
            })

            return id
        },
        get: (id: string): RulesFile => {
            const entry = files.get(id)

            if (entry === undefined) {
                throw new InvalidRequestError('The rules file expired; choose it again')
            }

            return entry.file
        },
    }
}
