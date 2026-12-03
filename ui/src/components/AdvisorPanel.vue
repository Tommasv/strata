<script setup lang="ts">
import {
    Check,
    ChevronDown,
    ChevronRight,
    CircleCheck,
    Copy,
    FlaskConical,
    Gauge,
    Lightbulb,
    ListTree,
    Trash2,
} from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { post, type AdvisorReport, type ExplainRow, type Finding, type Suggestion } from '../api'
import { askConfirmation } from '../confirm'
import { bytes, count } from '../format'

const props = defineProps<{
    report: AdvisorReport
    sql: string
    root: string
    writable: boolean
}>()

type Trial = {
    table: string
    indexName: string
    report: AdvisorReport
}

const trial = ref<Trial | null>(null)
const error = ref<string | null>(null)
const copied = ref<string | null>(null)
const open = ref(new Set(props.report.findings.map((finding, index) => finding.severity === 'high' ? index : -1)))
const severityClass = {
    high: 'error',
    medium: 'warning',
    low: 'info',
    info: '',
}
const summary = computed(() => ({
    high: props.report.findings.filter((finding) => finding.severity === 'high').length,
    medium: props.report.findings.filter((finding) => finding.severity === 'medium').length,
    low: props.report.findings.filter((finding) => finding.severity === 'low' || finding.severity === 'info').length,
}))
const verdict = computed(() => {
    if (summary.value.high > 0) {
        return 'This query has problems that make it slow on larger tables.'
    }

    if (summary.value.medium > 0) {
        return 'This query works, but can be made faster.'
    }

    return props.report.findings.length > 0
        ? 'Only minor remarks; the plan looks fine.'
        : 'The execution plan looks fine.'
})

const toggle = (index: number) => {
    const next = new Set(open.value)

    if (next.has(index)) {
        next.delete(index)
    } else {
        next.add(index)
    }

    open.value = next
}

const hint = (finding: Finding): string => {
    if (finding.suggestion !== null) {
        return `Fix: add index ${finding.suggestion.indexName}`
    }

    return finding.rewrite !== null ? 'Fix: rewrite the condition' : finding.detail.split('. ')[0]
}

const copy = async (text: string) => {
    await navigator.clipboard.writeText(text)
    copied.value = text
    setTimeout(() => {
        copied.value = null
    }, 1500)
}

const tryIndex = async (suggestion: Suggestion) => {
    error.value = null
    const answer = await askConfirmation({
        title: `Try ${suggestion.indexName}?`,
        message: `Strata creates the index on ${suggestion.table}, explains the query again and shows the new plan. `
            + 'You can remove the index again with one click.',
        code: suggestion.sql,
        action: 'Create and compare',
    })

    if (answer === null) {
        return
    }

    try {
        trial.value = await post<Trial>(`${props.root}/advisor/try`, {
            sql: props.sql,
            indexSql: suggestion.sql,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const removeTrial = async () => {
    if (trial.value === null) {
        return
    }

    await post(`${props.root}/advisor/drop-index`, {
        table: trial.value.table,
        indexName: trial.value.indexName,
    })
    trial.value = null
}

const accessClass = (access: ExplainRow['access']): string => {
    if (access === null) {
        return ''
    }

    if (access === 'table-scan') {
        return 'error'
    }

    return access === 'index-scan' ? 'warning' : 'success'
}
</script>

<template>
    <div class="advisor">
        <div v-if="error" class="callout error">{{ error }}</div>
        <div class="card summary">
            <span class="summary-icon" :class="summary.high > 0 ? 'bad' : summary.medium > 0 ? 'meh' : 'good'">
                <Gauge class="icon" />
            </span>
            <div class="summary-text">
                <strong>{{ verdict }}</strong>
                <span class="muted small">
                    <template v-if="report.analyze">
                        Ran in {{ report.analyze.durationMs }} ms · returned {{ count(report.analyze.resultRows) }}
                        rows · examined {{ count(report.analyze.examinedRows) }} rows
                    </template>
                    <template v-else>Based on EXPLAIN; the query was not executed.</template>
                    <template v-if="! report.parsed">
                        The statement could not be parsed, so only the plan was used.
                    </template>
                </span>
            </div>
            <span class="spacer" />
            <span v-if="summary.high" class="badge error">{{ summary.high }} high</span>
            <span v-if="summary.medium" class="badge warning">{{ summary.medium }} medium</span>
            <span v-if="summary.low" class="badge info">{{ summary.low }} low</span>
        </div>

        <div v-if="report.findings.length === 0" class="card empty-state">
            <span class="empty-icon"><CircleCheck class="icon" /></span>
            <h3>No problems found</h3>
            <p>The plan uses indexes for every table and needs no sorting or temporary tables.</p>
        </div>

        <div v-else class="card findings">
            <div v-for="(finding, index) in report.findings" :key="index" class="finding">
                <button class="finding-head" @click="toggle(index)">
                    <ChevronDown v-if="open.has(index)" class="icon-sm faint" />
                    <ChevronRight v-else class="icon-sm faint" />
                    <span class="badge" :class="severityClass[finding.severity]">{{ finding.severity }}</span>
                    <span class="finding-title">{{ finding.title }}</span>
                    <span v-if="! open.has(index)" class="finding-hint faint">{{ hint(finding) }}</span>
                </button>
                <div v-if="open.has(index)" class="finding-body">
                    <p>{{ finding.detail }}</p>
                    <div v-if="finding.suggestion || finding.rewrite" class="callout accent">
                        <Lightbulb class="icon" />
                        <div class="fix-body">
                            <strong>How to fix</strong>
                            <template v-if="finding.rewrite">
                                <span class="muted small">Rewrite the condition</span>
                                <div class="code-row">
                                    <code class="code-block mono">{{ finding.rewrite }}</code>
                                    <button class="btn ghost icon-only" title="Copy" @click="copy(finding.rewrite)">
                                        <Check v-if="copied === finding.rewrite" class="icon-sm" />
                                        <Copy v-else class="icon-sm" />
                                    </button>
                                </div>
                            </template>
                            <template v-if="finding.suggestion">
                                <span class="muted small">
                                    {{ finding.suggestion.description }}
                                    <template v-if="finding.suggestion.estimatedBytes !== null">
                                        · about {{ bytes(finding.suggestion.estimatedBytes) }}
                                    </template>
                                </span>
                                <div class="code-row">
                                    <code class="code-block mono">{{ finding.suggestion.sql }}</code>
                                    <button
                                        class="btn ghost icon-only"
                                        title="Copy"
                                        @click="copy(finding.suggestion.sql)"
                                    >
                                        <Check v-if="copied === finding.suggestion.sql" class="icon-sm" />
                                        <Copy v-else class="icon-sm" />
                                    </button>
                                </div>
                                <div v-if="writable">
                                    <button class="btn" @click="tryIndex(finding.suggestion)">
                                        <FlaskConical class="icon-sm" />Try this index
                                    </button>
                                </div>
                            </template>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <div v-if="trial" class="card">
            <div class="card-head">
                <FlaskConical class="icon-sm faint" />
                <h3>Plan with {{ trial.indexName }}</h3>
                <span
                    class="badge"
                    :class="trial.report.findings.length < report.findings.length ? 'success' : 'warning'"
                >
                    {{ trial.report.findings.length }} finding(s) left
                </span>
                <span class="spacer" />
                <button class="btn danger" @click="removeTrial"><Trash2 class="icon-sm" />Remove index</button>
                <button class="btn primary" @click="trial = null"><Check class="icon-sm" />Keep index</button>
            </div>
            <table class="data-table">
                <thead>
                    <tr>
                        <th>Table</th>
                        <th>Access</th>
                        <th>Key</th>
                        <th class="num">Rows</th>
                        <th>Extra</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="(row, index) in trial.report.explain" :key="index">
                        <td class="mono">{{ row.table }}</td>
                        <td><span class="badge" :class="accessClass(row.access)">{{ row.type }}</span></td>
                        <td class="mono">{{ row.key }}</td>
                        <td class="num">{{ row.rows }}</td>
                        <td class="muted">{{ row.extra }}</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="card">
            <div class="card-head"><ListTree class="icon-sm faint" /><h3>Execution plan</h3></div>
            <div class="table-scroll">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Select type</th>
                            <th>Table</th>
                            <th>Access</th>
                            <th>Possible keys</th>
                            <th>Key</th>
                            <th class="num">Rows</th>
                            <th v-if="report.analyze" class="num">Actual rows</th>
                            <th>Extra</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(row, index) in report.explain" :key="index">
                            <td class="faint">{{ row.id }}</td>
                            <td>{{ row.selectType }}</td>
                            <td class="mono">{{ row.table }}</td>
                            <td><span class="badge" :class="accessClass(row.access)">{{ row.type ?? '—' }}</span></td>
                            <td class="mono muted">{{ row.possibleKeys }}</td>
                            <td class="mono">{{ row.key }}</td>
                            <td class="num">{{ row.rows }}</td>
                            <td v-if="report.analyze" class="num">{{ row.actualRows }}</td>
                            <td class="muted">{{ row.extra }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </div>
</template>

<style scoped>
.advisor {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.summary {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 16px;
}

.summary-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 11px;
    flex-shrink: 0;
}

.summary-icon.bad {
    background: var(--error-soft);
    color: var(--error-text);
}

.summary-icon.meh {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.summary-icon.good {
    background: var(--success-soft);
    color: var(--success-text);
}

.summary-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.small {
    font-size: 12px;
}

.findings {
    overflow: hidden;
}

.finding + .finding {
    border-top: 1px solid var(--border);
}

.finding-head {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 12px 14px;
    border: none;
    background: transparent;
    text-align: left;
}

.finding-head:hover {
    background: var(--hover);
}

.finding-title {
    font-weight: 600;
    color: var(--text);
}

.finding-hint {
    margin-left: auto;
    font-size: 12.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 40%;
}

.finding-body {
    padding: 0 14px 14px 48px;
    color: var(--text-2);
}

.finding-body p {
    margin: 0 0 10px;
}

.fix-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1;
    min-width: 0;
}

.code-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
}

.code-row .code-block {
    flex: 1;
    display: block;
    background: var(--surface);
}

@media (width <= 900px) {
    .finding-hint {
        display: none;
    }

    .finding-body {
        padding-left: 14px;
    }
}
</style>
