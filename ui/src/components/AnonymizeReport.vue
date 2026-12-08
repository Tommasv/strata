<script setup lang="ts">
import { CircleAlert, Download, ShieldCheck } from 'lucide-vue-next'
import { computed } from 'vue'
import {
    count,
    downloadText,
    keepRule,
    ruleLabels,
    rulesFileName,
    rulesFileText,
    sourceLabels,
    type AnonymizeReport,
} from '../anonymize'

const props = defineProps<{
    report: AnonymizeReport
    database: string
    stateSaved?: boolean | null
    stateError?: string | null
}>()

const values = computed(() => props.report.columns.reduce((sum, item) => sum + item.values, 0))
const rows = computed(() => props.report.tables.reduce((sum, item) => sum + item.rows, 0))

const download = () => downloadText(rulesFileName, rulesFileText([
    ...props.report.columns,
    ...props.report.kept.map((item) => ({
        ...item,
        rule: keepRule,
    })),
], props.database))
</script>

<template>
    <div class="report">
        <div class="summary">
            <span class="badge"><ShieldCheck class="icon-sm" /></span>
            <div>
                <strong v-if="report.columns.length > 0">
                    Replaced {{ count(values) }} values in {{ report.columns.length }}
                    {{ report.columns.length === 1 ? 'column' : 'columns' }} ({{ count(rows) }} rows,
                    {{ report.tables.length }} {{ report.tables.length === 1 ? 'table' : 'tables' }})
                </strong>
                <strong v-else>No column was replaced</strong>
                <p class="muted small">
                    <template v-if="stateSaved === true">Saved as a state, so you can return to it any time.</template>
                    <template v-else-if="stateSaved === false">
                        Saving the state failed: {{ stateError ?? 'unknown error' }}
                    </template>
                    <template v-else>Only counts are shown; no value leaves the database.</template>
                </p>
            </div>
            <span class="spacer" />
            <button type="button" class="btn" @click="download">
                <Download class="icon-sm" />Rules file
            </button>
        </div>

        <div v-if="report.columns.length > 0" class="table-wrap scroll">
            <table>
                <thead>
                    <tr>
                        <th>Column</th>
                        <th>Replaced with</th>
                        <th class="found">Found</th>
                        <th class="number">Values</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="item in report.columns" :key="`${item.table}.${item.column}`">
                        <td class="mono">{{ item.table }}.{{ item.column }}</td>
                        <td>{{ ruleLabels[item.rule] ?? item.rule }}</td>
                        <td class="faint found">{{ sourceLabels[item.source] ?? item.source }}</td>
                        <td class="number mono">{{ count(item.values) }}</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div v-if="report.suspects.length > 0" class="callout warning">
            <CircleAlert class="icon" />
            <div class="list">
                <strong>
                    {{ report.suspects.length }} possibly personal
                    {{ report.suspects.length === 1 ? 'column was' : 'columns were' }} left as they are
                </strong>
                <span v-for="item in report.suspects" :key="`${item.table}.${item.column}`" class="small">
                    <code>{{ item.table }}.{{ item.column }}</code>
                    <span class="muted">
                        · {{ item.matches > 0
                            ? `${item.matches} of ${item.sampled} sampled values look like personal data`
                            : item.reason === 'data' ? 'the sampled values look like personal data'
                                : 'the name suggests free text' }}
                    </span>
                </span>
                <span class="faint small">
                    Add a rule for them or mark them as „keep“ in the rules file.
                </span>
            </div>
        </div>

        <div v-if="report.missing.length > 0" class="callout warning">
            <CircleAlert class="icon" />
            <div class="list">
                <strong>The rules file names columns that do not exist</strong>
                <span class="small">
                    <code v-for="item in report.missing" :key="`${item.table}.${item.column}`" class="chip">
                        {{ item.table }}.{{ item.column }}
                    </code>
                </span>
            </div>
        </div>

        <p v-if="report.kept.length > 0" class="faint small kept">
            Kept on purpose:
            <code v-for="item in report.kept" :key="`${item.table}.${item.column}`" class="chip">
                {{ item.table }}.{{ item.column }}
            </code>
        </p>
    </div>
</template>

<style scoped>
.report {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.summary {
    display: flex;
    align-items: flex-start;
    gap: 10px;
}

.summary p {
    margin: 2px 0 0;
}

.badge {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex-shrink: 0;
}

.table-wrap {
    max-height: 260px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}

table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
}

th,
td {
    padding: 6px 10px;
    text-align: left;
    white-space: nowrap;
}

th {
    position: sticky;
    top: 0;
    background: var(--surface-2, var(--surface));
    font-weight: 600;
    color: var(--text-2);
}

tbody tr + tr td {
    border-top: 1px solid var(--border);
}

td.mono {
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
}

.number {
    text-align: right;
}

.list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.list code {
    overflow-wrap: anywhere;
}

.kept {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 0;
}

.small {
    font-size: 12.5px;
}

@media (width <= 560px) {
    .summary {
        flex-wrap: wrap;
    }

    .found {
        display: none;
    }

    td.mono {
        max-width: 170px;
    }
}
</style>
