import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { stripComments } from '../sql.js'
import type { MigrationReport, Severity, StatementReport } from './analyze.js'

export type Source = {
    file: string | null
    sql: string
}

const sqlFiles = async (directory: string): Promise<string[]> => {
    const files: string[] = []

    for (const entry of await readdir(directory, {
        withFileTypes: true,
    })) {
        const path = join(directory, entry.name)

        if (entry.isDirectory()) {
            files.push(...await sqlFiles(path))
        } else if (entry.name.toLowerCase().endsWith('.sql')) {
            files.push(path)
        }
    }

    return files
}

const byName = (a: string, b: string): number => {
    const name = (path: string): string => path.split('/').at(-1) ?? path

    return name(a).localeCompare(name(b), 'en', {
        numeric: true,
    }) || a.localeCompare(b)
}

export const readSources = async (paths: string[], stdin: () => Promise<string>): Promise<Source[]> => {
    const sources: Source[] = []

    for (const path of paths) {
        if (path === '-') {
            sources.push({
                file: null,
                sql: await stdin(),
            })
            continue
        }

        if ((await stat(path)).isDirectory()) {
            for (const file of (await sqlFiles(path)).sort(byName)) {
                sources.push({
                    file: relative(process.cwd(), file) || file,
                    sql: await readFile(file, 'utf8'),
                })
            }

            continue
        }

        sources.push({
            file: path,
            sql: await readFile(path, 'utf8'),
        })
    }

    return sources
}

const effectLabel: Record<StatementReport['effect'], string> = {
    'none': 'no schema change',
    'instant': 'instant',
    'in-place': 'in place, writes go on',
    'rebuild': 'rebuilds in place, writes go on',
    'blocking': 'BLOCKS WRITES',
}

const duration = (value: number | null): string => {
    if (value === null || value < 1) {
        return ''
    }

    return value < 90 ? `, ~${Math.round(value)} s` : value < 5400 ? `, ~${Math.round(value / 60)} min`
        : `, ~${(value / 3600).toFixed(1)} h`
}

const indent = (text: string, prefix: string): string => text.split('\n').map((line) => `${prefix}${line}`)
    .join('\n')

export const formatReport = (report: MigrationReport): string[] => {
    const lines = [`Checked for ${report.target.label}${report.target.source === 'given' ? ' (given)' : ''}`
        + `${report.database === null ? ', without table sizes' : `, tables of ${report.database}`}`]

    for (const statement of report.statements.filter((item) => item.effect !== 'none' || item.findings.length > 0)) {
        const where = `${statement.file ?? 'stdin'}:${statement.line}`
        const how = statement.algorithm === null
            ? ''
            : ` (${statement.algorithm.toUpperCase()}, LOCK=${statement.lock?.toUpperCase()}`
                + `${duration(statement.estimateSeconds)})`
        lines.push('', `${where}  ${statement.table ?? ''}  ${effectLabel[statement.effect]}${how}`)
        lines.push(indent(stripComments(statement.sql).replace(/\s+/g, ' ').slice(0, 300), '  '))

        for (const finding of statement.findings) {
            lines.push(`  ${finding.severity.padEnd(7)} ${finding.rule}: ${finding.detail}`)

            if (finding.safer !== null) {
                lines.push(indent(finding.safer, '            '))
            }
        }
    }

    const { error, warning, info } = report.counts
    lines.push('', `${report.statements.length} statements: ${error} errors, ${warning} warnings, ${info} notes`)

    return lines
}

export const failsOn = (value: string | undefined): Severity => {
    if (value === undefined || value === 'warning') {
        return 'warning'
    }

    if (value !== 'error') {
        throw new Error('--fail-on takes error or warning')
    }

    return 'error'
}

export const failed = (report: MigrationReport, failOn: Severity): boolean =>
    report.counts.error > 0 || (failOn === 'warning' && report.counts.warning > 0)
