<script setup lang="ts">
import { ChevronDown, CircleAlert, Copy, Download, FileUp, PenLine, ShieldCheck, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
    downloadText,
    keepRule,
    ruleLabels,
    rulesFileName,
    rulesFileText,
    sourceLabels,
    type AnonymizeReport as Report,
    type ColumnName,
    type ColumnRule,
    type RuleSource,
    type SourcedRule,
    type SuspectColumn,
} from '../anonymize'
import { base, get, post, waitForOperation, type Operation } from '../api'
import { loadDatabases } from '../state'
import AnonymizeReport from './AnonymizeReport.vue'

const props = defineProps<{
    connection: string
    database: string
    mode: 'duplicate' | 'rename' | 'anonymize'
}>()

const emit = defineEmits<{
    close: []
}>()

type RuleRow = ColumnName & {
    columnType: string
    rule: string
    source: RuleSource | null
}

type ColumnInfo = ColumnName & {
    columnType: string
}

type AnonymizeInfo = {
    rules: string[]
    detected: Array<SourcedRule & {
        columnType: string
    }>
    suspects: SuspectColumn[]
    columns: ColumnInfo[]
}

type RulesFileAnswer = {
    rules: SourcedRule[]
    missing: ColumnRule[]
    kept: ColumnName[]
    suspects: SuspectColumn[]
}

const router = useRouter()
const suffix = props.mode === 'anonymize' ? '_anon' : props.mode === 'duplicate' ? '_copy' : '_new'
const target = ref(`${props.database}${suffix}`)
const confirmText = ref('')
const error = ref<string | null>(null)
const running = ref<Operation | null>(null)
const busy = ref(false)
const info = ref<AnonymizeInfo | null>(null)
const rows = ref<RuleRow[]>([])
const missing = ref<ColumnRule[]>([])
const loadedFile = ref<string | null>(null)
const saveState = ref(true)
const extraColumn = ref('')
const report = ref<{
    report: Report
    stateSaved: boolean | null
    stateError: string | null
} | null>(null)
const input = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const validName = computed(() => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(target.value)
    && target.value !== props.database)
const titles = {
    duplicate: 'Duplicate database',
    rename: 'Rename database',
    anonymize: 'Anonymized copy',
}
const descriptions = {
    duplicate: 'Creates a full copy with data, views, triggers and routines under a new name.',
    rename: 'Moves every table, view, trigger and routine to a new name and removes the old database. Saved '
        + 'states move with it.',
    anonymize: 'Creates a copy in which personal data is replaced with made-up values. The original stays '
        + 'untouched and nothing leaves this server.',
}
const replaced = computed(() => rows.value.filter((row) => row.rule !== '' && row.rule !== keepRule))
const undecided = computed(() => rows.value.filter((row) => row.rule === '').length)
const canSubmit = computed(() => validName.value && ! busy.value
    && (props.mode !== 'rename' || confirmText.value === props.database)
    && (props.mode !== 'anonymize' || replaced.value.length > 0))
const extraCandidates = computed(() => (info.value?.columns ?? []).filter((column) => ! rows.value
    .some((row) => row.table === column.table && row.column === column.column)))
const typeOf = (item: ColumnName): string => info.value?.columns
    .find((column) => column.table === item.table && column.column === item.column)?.columnType ?? ''

const buildRows = (rules: SourcedRule[], kept: ColumnName[], suspects: SuspectColumn[]): RuleRow[] => [
    ...suspects.map((item) => ({
        table: item.table,
        column: item.column,
        columnType: typeOf(item),
        rule: '',
        source: null,
    })),
    ...rules.map((item) => ({
        table: item.table,
        column: item.column,
        columnType: typeOf(item),
        rule: item.rule,
        source: item.source,
    })),
    ...kept.map((item) => ({
        ...item,
        columnType: typeOf(item),
        rule: keepRule,
        source: 'file' as const,
    })),
]

const addExtra = () => {
    const column = extraCandidates.value.find((item) => `${item.table}.${item.column}` === extraColumn.value)

    if (column !== undefined) {
        rows.value.push({
            ...column,
            rule: 'clear',
            source: 'manual',
        })
        extraColumn.value = ''
    }
}

const loadFile = async (event: Event) => {
    const element = event.target as HTMLInputElement
    const file = element.files?.[0]
    element.value = ''

    if (file === undefined) {
        return
    }

    error.value = null

    try {
        const answer = await post<RulesFileAnswer>(`${base(props.connection, props.database)}/anonymize/rules-file`, {
            text: await file.text(),
        })
        rows.value = buildRows(answer.rules, answer.kept, answer.suspects)
        missing.value = answer.missing
        loadedFile.value = file.name
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const downloadRules = () => downloadText(rulesFileName, rulesFileText(rows.value
    .filter((row) => row.rule !== '')
    .map((row) => ({
        table: row.table,
        column: row.column,
        rule: row.rule,
    })), props.database))

const open = async () => {
    await loadDatabases(props.connection)
    emit('close')
    await router.push(`/c/${props.connection}/db/${target.value}`)
}

const submit = async () => {
    if (! canSubmit.value) {
        return
    }

    busy.value = true
    error.value = null
    const root = base(props.connection, props.database)

    try {
        if (props.mode === 'rename') {
            await post(`${root}/rename`, {
                target: target.value,
                confirmText: confirmText.value,
            })
        } else {
            const response = await post<{
                operationId: string
            }>(`${root}/${props.mode === 'duplicate' ? 'duplicate' : 'anonymize'}`, props.mode === 'duplicate'
                ? {
                    target: target.value,
                }
                : {
                    target: target.value,
                    rules: replaced.value.map((row) => ({
                        table: row.table,
                        column: row.column,
                        rule: row.rule,
                        source: row.source ?? 'manual',
                    })),
                    kept: rows.value.filter((row) => row.rule === keepRule).map((row) => ({
                        table: row.table,
                        column: row.column,
                    })),
                    missing: missing.value,
                    saveState: saveState.value,
                })
            const result = await waitForOperation(response.operationId, (operation) => {
                running.value = operation
            })

            if (result.state !== 'done') {
                throw new Error(result.error ?? `The ${props.mode} was rolled back`)
            }

            const detail = result.detail ?? {}

            if (props.mode === 'anonymize' && detail.report !== undefined && detail.report !== null) {
                report.value = {
                    report: detail.report as Report,
                    stateSaved: typeof detail.stateSaved === 'boolean' ? detail.stateSaved : null,
                    stateError: typeof detail.stateError === 'string' ? detail.stateError : null,
                }
                busy.value = false
                running.value = null
                await loadDatabases(props.connection)

                return
            }
        }
    } catch (failure) {
        error.value = (failure as Error).message
        busy.value = false
        running.value = null

        return
    }

    await open()
}

onMounted(async () => {
    if (props.mode === 'anonymize') {
        try {
            info.value = await get<AnonymizeInfo>(`${base(props.connection, props.database)}/anonymize`)
            rows.value = buildRows(info.value.detected, [], info.value.suspects)
        } catch (failure) {
            error.value = (failure as Error).message
        }
    }

    await nextTick()
    input.value?.focus()
})
</script>

<template>
    <div class="overlay" @click.self="! busy && emit('close')">
        <form
            class="dialog"
            :class="{ wide: mode === 'anonymize' }"
            @submit.prevent="submit"
            @keydown.esc="! busy && emit('close')"
        >
            <div class="dialog-head">
                <span class="dialog-icon">
                    <ShieldCheck v-if="mode === 'anonymize'" class="icon" />
                    <PenLine v-else-if="mode === 'rename'" class="icon" />
                    <Copy v-else class="icon" />
                </span>
                <div>
                    <h3>{{ titles[mode] }}</h3>
                    <p class="muted small">{{ descriptions[mode] }}</p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" :disabled="busy" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <label v-if="report === null" class="field">
                <span class="label">{{ mode === 'rename' ? 'New name' : 'Name of the copy' }}</span>
                <input
                    ref="input"
                    v-model="target"
                    class="input mono"
                    autocomplete="off"
                    spellcheck="false"
                    :disabled="busy"
                >
            </label>

            <template v-if="mode === 'anonymize' && report === null">
                <div class="field">
                    <div class="label-row">
                        <span class="label">Columns to replace</span>
                        <span class="spacer" />
                        <input ref="fileInput" type="file" accept=".yaml,.yml" hidden @change="loadFile">
                        <button type="button" class="btn ghost small-btn" :disabled="busy" @click="fileInput?.click()">
                            <FileUp class="icon-sm" />Load rules file
                        </button>
                        <button
                            type="button"
                            class="btn ghost small-btn"
                            :disabled="busy || rows.length === 0"
                            @click="downloadRules"
                        >
                            <Download class="icon-sm" />Download
                        </button>
                    </div>
                    <div v-if="info === null && error === null" class="skeleton" />
                    <div v-else-if="info" class="rules scroll">
                        <p v-if="rows.length === 0" class="muted small empty">
                            No personal columns were recognised by name or by their data. Add them below.
                        </p>
                        <div
                            v-for="row in rows"
                            :key="`${row.table}.${row.column}`"
                            class="rule"
                            :class="{ undecided: row.rule === '', kept: row.rule === keepRule }"
                        >
                            <span class="column-cell">
                                <span class="mono column">{{ row.table }}.{{ row.column }}</span>
                                <span class="faint small">{{ row.columnType }}</span>
                            </span>
                            <span v-if="row.rule === ''" class="tag warning-tag">check</span>
                            <span v-else-if="row.source" class="tag">{{ sourceLabels[row.source] }}</span>
                            <span v-else />
                            <span class="select">
                                <select v-model="row.rule" :aria-label="`Rule for ${row.table}.${row.column}`">
                                    <option v-if="row.rule === ''" value="">Leave as it is…</option>
                                    <option v-for="rule in info.rules" :key="rule" :value="rule">
                                        {{ ruleLabels[rule] ?? rule }}
                                    </option>
                                    <option :value="keepRule">{{ ruleLabels[keepRule] }}</option>
                                </select>
                                <ChevronDown class="icon-sm chevron" />
                            </span>
                        </div>
                    </div>
                    <div v-if="info" class="add-row">
                        <span class="select grow">
                            <select v-model="extraColumn" aria-label="Add another column">
                                <option value="">Add another column…</option>
                                <option
                                    v-for="column in extraCandidates"
                                    :key="`${column.table}.${column.column}`"
                                    :value="`${column.table}.${column.column}`"
                                >
                                    {{ column.table }}.{{ column.column }} ({{ column.columnType }})
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                        <button type="button" class="btn" :disabled="extraColumn === ''" @click="addExtra">Add</button>
                    </div>
                    <p v-if="loadedFile" class="faint small">
                        Rules from {{ loadedFile }}; other columns as recognised.
                    </p>
                    <div v-if="missing.length > 0" class="callout warning">
                        <CircleAlert class="icon" />
                        <span>
                            The rules file names columns that do not exist:
                            <code v-for="item in missing" :key="`${item.table}.${item.column}`" class="chip">
                                {{ item.table }}.{{ item.column }}
                            </code>
                        </span>
                    </div>
                    <p class="faint small">
                        <template v-if="undecided > 0">
                            {{ undecided }} {{ undecided === 1 ? 'column looks' : 'columns look' }} personal by name or
                            data: pick a rule or „Keep“.
                        </template>
                        The same value gets the same replacement everywhere, unique columns stay unique, e-mails end
                        with @example.test, NULL and empty values stay empty. Only counts are reported.
                    </p>
                </div>
                <label class="switch">
                    <input v-model="saveState" type="checkbox" :disabled="busy">
                    <span class="track" />
                    Save the copy as a state
                </label>
            </template>

            <AnonymizeReport
                v-if="report"
                :report="report.report"
                :database="database"
                :state-saved="report.stateSaved"
                :state-error="report.stateError"
            />

            <label v-if="mode === 'rename'" class="field">
                <span class="label">Type <code class="inline-code">{{ database }}</code> to confirm</span>
                <input v-model="confirmText" class="input mono" autocomplete="off" spellcheck="false" :disabled="busy">
            </label>

            <div v-if="running" class="progress-block">
                <div class="progress">
                    <span
                        :style="{
                            width: `${running.progress && running.progress.total > 0
                                ? (running.progress.done / running.progress.total) * 100 : 5}%`,
                        }"
                    />
                </div>
                <span class="muted small">
                    {{ running.progress?.step ?? 'Starting' }}
                    <code v-if="running.progress?.table">{{ running.progress.table }}</code>
                </span>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div v-if="report" class="actions">
                <button type="button" class="btn" @click="emit('close')">Close</button>
                <button type="button" class="btn primary" @click="open">Open {{ target }}</button>
            </div>
            <div v-else class="actions">
                <button type="button" class="btn" :disabled="busy" @click="emit('close')">Cancel</button>
                <button type="submit" class="btn primary" :disabled="! canSubmit">
                    {{ busy ? 'Working…' : titles[mode] }}
                </button>
            </div>
        </form>
    </div>
</template>

<style scoped>
.overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    padding: 24px;
    background: rgb(10 10 14 / 0.45);
    backdrop-filter: blur(2px);
}

.dialog {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: min(560px, 100%);
    max-height: calc(100vh - 48px);
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.dialog.wide {
    width: min(760px, 100%);
}

.dialog-head {
    display: flex;
    align-items: flex-start;
    gap: 12px;
}

.dialog-head p {
    margin: 2px 0 0;
}

.dialog-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex-shrink: 0;
}

h3 {
    font-size: 15px;
    font-weight: 650;
}

.small {
    font-size: 12.5px;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.rules {
    max-height: 300px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}

.label-row {
    display: flex;
    align-items: center;
    gap: 4px;
}

.small-btn {
    height: 28px;
    padding: 0 8px;
    font-size: 12.5px;
}

.rule {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto 170px;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
}

.rule.undecided {
    background: var(--warning-soft, transparent);
}

.rule.kept .column {
    color: var(--faint);
}

.column-cell {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.tag {
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text-2);
    font-size: 11.5px;
    white-space: nowrap;
}

.warning-tag {
    background: var(--warning-soft, var(--surface-2));
    color: var(--warning-text, var(--text-2));
}

.rule + .rule {
    border-top: 1px solid var(--border);
}

.column {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rule .select select {
    width: 100%;
    height: 28px;
}

.empty {
    padding: 10px;
    margin: 0;
}

.add-row {
    display: flex;
    gap: 8px;
}

.grow {
    flex: 1;
}

.grow select {
    width: 100%;
}

.progress-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

@media (width <= 560px) {
    .rules {
        max-height: 44dvh;
    }

    .rule {
        grid-template-columns: minmax(0, 1fr) auto;
        row-gap: 6px;
    }

    .rule .select {
        grid-column: 1 / 3;
    }

    .column-cell {
        flex-direction: column;
        gap: 0;
    }
}
</style>
