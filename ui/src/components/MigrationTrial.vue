<script setup lang="ts">
import {
    ArrowRightLeft,
    CircleAlert,
    CircleCheck,
    FlaskConical,
    LoaderCircle,
    Rows3,
    Undo2,
    X,
} from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { RouterLink } from 'vue-router'
import {
    base,
    get,
    post,
    waitForOperation,
    withConfirmation,
    type Operation,
    type QueryResult,
    type SchemaDiff,
} from '../api'
import { askConfirmation } from '../confirm'
import { count } from '../format'

type TableCount = {
    table: string
    savedRows: number | null
    currentRows: number | null
    schemaChanged: boolean
}

type Trial = {
    snapshotId: string
    stateName: string
    storage: string
    startedAt: string
    statements: Array<Pick<QueryResult, 'statement' | 'durationMs' | 'affectedRows' | 'error'>>
    changes: SchemaDiff['changes']
    rows: TableCount[]
    undone: boolean
}

type Phase = 'idle' | 'saving' | 'running' | 'comparing' | 'undoing'

const props = defineProps<{
    connection: string
    database: string
}>()

const root = computed(() => base(props.connection, props.database))
const storageKey = computed(() => `strata.migrationTrial.${props.connection}.${props.database}`)
const phase = ref<Phase>('idle')
const progress = ref<Operation['progress'] | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

const readStored = (): Trial | null => {
    try {
        const stored = window.localStorage.getItem(storageKey.value)

        return stored === null ? null : JSON.parse(stored) as Trial
    } catch {
        return null
    }
}

const trial = ref<Trial | null>(readStored())

const store = (value: Trial | null) => {
    trial.value = value

    if (value === null) {
        window.localStorage.removeItem(storageKey.value)
    } else {
        window.localStorage.setItem(storageKey.value, JSON.stringify(value))
    }
}

const busy = computed(() => phase.value !== 'idle')
const failed = computed(() => trial.value?.statements.find((statement) => statement.error !== null) ?? null)
const totalMs = computed(() => (trial.value?.statements ?? []).reduce((total, item) => total + item.durationMs, 0))
const rowChanges = computed(() => (trial.value?.rows ?? []).filter((item) => item.savedRows !== null
    && item.currentRows !== null && item.savedRows !== item.currentRows))

const duration = (ms: number): string => {
    if (ms < 1000) {
        return `${ms} ms`
    }

    return ms < 90000 ? `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s` : `${Math.round(ms / 60000)} min`
}

const firstLine = (sql: string): string => sql.trim().replace(/\s+/g, ' ')

const kindClass = {
    added: 'success',
    removed: 'error',
    changed: 'warning',
}

const percent = computed(() => {
    const current = progress.value

    return current === null || current.total === 0 ? null : Math.round(current.done / current.total * 100)
})

const compareWithState = async (current: Trial): Promise<Trial> => {
    phase.value = 'comparing'
    const [diff, rows] = await Promise.all([
        get<SchemaDiff>(`/api/c/${encodeURIComponent(props.connection)}/diff?from=`
            + `${encodeURIComponent(current.storage)}&to=${encodeURIComponent(props.database)}`),
        get<TableCount[]>(`${root.value}/snapshots/${current.snapshotId}/compare`),
    ])

    return {
        ...current,
        changes: diff.changes,
        rows,
    }
}

const start = async (sql: string, statementCount: number | null) => {
    error.value = null
    notice.value = null
    const statements = statementCount === null
        ? 'the migration'
        : `the ${statementCount === 1 ? 'statement' : `${statementCount} statements`}`
    const answer = await askConfirmation({
        title: `Try the migration on ${props.database}?`,
        message: `Strata saves the state of ${props.database} first, then runs ${statements} on it one by one and `
            + 'shows how long each took and what changed. Undo puts the database back as it was with one click.',
        action: 'Save state and run',
        expected: null,
    })

    if (answer === null) {
        return
    }

    try {
        phase.value = 'saving'
        progress.value = null
        const response = await post<{
            operationId: string
        }>(`${root.value}/migration-trial`)
        const saved = await waitForOperation(response.operationId, (operation) => {
            progress.value = operation.progress
        })

        if (saved.state !== 'done' || ! saved.snapshotId) {
            throw new Error(saved.error ?? 'Saving the state failed')
        }

        const overview = await get<{
            snapshots: Array<{
                id: string
                name: string
                storageDatabase: string
            }>
        }>(`${root.value}/snapshots`)
        const state = overview.snapshots.find((item) => item.id === saved.snapshotId)

        if (state === undefined) {
            throw new Error('The saved state is gone')
        }

        phase.value = 'running'
        const results = await withConfirmation((confirmation) => post<QueryResult[]>(`${root.value}/query`, {
            sql,
            confirmed: true,
            ...confirmation,
        }))
        const current: Trial = {
            snapshotId: state.id,
            stateName: state.name,
            storage: state.storageDatabase,
            startedAt: new Date().toISOString(),
            statements: (results ?? []).map((result) => ({
                statement: result.statement,
                durationMs: result.durationMs,
                affectedRows: result.affectedRows,
                error: result.error,
            })),
            changes: [],
            rows: [],
            undone: false,
        }

        if (results === null) {
            store(null)
            notice.value = `Nothing ran. The state "${state.name}" stays saved; delete it on the States page if you `
                + 'do not need it.'

            return
        }

        store(await compareWithState(current))
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        phase.value = 'idle'
        progress.value = null
    }
}

const undo = async () => {
    const current = trial.value

    if (current === null) {
        return
    }

    const answer = await askConfirmation({
        title: 'Undo the migration?',
        message: `${props.database} goes back to "${current.stateName}". Its current tables are saved `
            + 'automatically first, so you can switch back on the States page.',
        action: 'Undo migration',
        expected: null,
    })

    if (answer === null) {
        return
    }

    error.value = null
    phase.value = 'undoing'
    progress.value = null

    try {
        const response = await withConfirmation((confirmation) => post<{
            operationId: string
        }>(`${root.value}/snapshots/${current.snapshotId}/restore`, {
            confirmed: true,
            ...confirmation,
        }))

        if (response === null) {
            return
        }

        const restored = await waitForOperation(response.operationId, (operation) => {
            progress.value = operation.progress
        })

        if (restored.state !== 'done') {
            throw new Error(restored.error ?? 'The restore did not finish')
        }

        store({
            ...current,
            undone: true,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        phase.value = 'idle'
        progress.value = null
    }
}

const dismiss = () => {
    store(null)
    error.value = null
    notice.value = null
}

defineExpose({
    start,
    busy,
})

const phaseLabel = computed(() => ({
    idle: '',
    saving: `Saving the state of ${props.database}`,
    running: 'Running the migration',
    comparing: 'Comparing with the saved state',
    undoing: `Putting ${props.database} back`,
})[phase.value])
</script>

<template>
    <div v-if="busy" class="card trial-progress" role="status">
        <LoaderCircle class="icon-sm spin" />
        <span>{{ phaseLabel }}…</span>
        <span v-if="percent !== null" class="faint small">{{ percent }} %</span>
        <span v-if="progress?.table" class="faint small mono">{{ progress.table }}</span>
    </div>

    <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
    <div v-if="notice" class="callout info"><CircleAlert class="icon" />{{ notice }}</div>

    <div v-if="trial && ! busy" class="card trial">
        <div class="card-head trial-head">
            <FlaskConical class="icon-sm faint" />
            <h3>Trial run</h3>
            <span v-if="trial.undone" class="badge">Undone</span>
            <span v-else-if="failed" class="badge error">Stopped at an error</span>
            <span v-else class="badge success">Ran</span>
            <span class="faint small">
                {{ trial.statements.length }} {{ trial.statements.length === 1 ? 'statement' : 'statements' }}
                · {{ duration(totalMs) }} on this server
            </span>
            <span class="spacer" />
            <button v-if="! trial.undone" class="btn primary" @click="undo">
                <Undo2 class="icon-sm" />Undo migration
            </button>
            <button class="btn ghost icon-only" title="Close" aria-label="Close the trial run" @click="dismiss">
                <X class="icon-sm" />
            </button>
        </div>

        <p v-if="trial.undone" class="trial-note">
            <CircleCheck class="icon-sm success-icon" />
            <span>
                {{ database }} is back at “{{ trial.stateName }}”. The tables as the migration left them were saved
                as a state too, see <RouterLink :to="`/c/${connection}/db/${database}/states`">States</RouterLink>.
            </span>
        </p>
        <p v-else class="trial-note">
            <span>
                Saved before the run as “{{ trial.stateName }}”.
                <template v-if="failed">
                    The statement that failed is marked; the ones after it did not run, and the ones before it stay
                    applied until you undo.
                </template>
            </span>
        </p>

        <div class="trial-table">
            <table class="data-table">
                <thead>
                    <tr>
                        <th class="num">#</th>
                        <th>Statement</th>
                        <th class="num">Time</th>
                        <th class="num">Rows</th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="(item, index) in trial.statements"
                        :key="index"
                        :class="{ failed: item.error !== null }"
                    >
                        <td class="num faint">{{ index + 1 }}</td>
                        <td class="statement">
                            <span class="mono sql-line" :title="item.statement">{{ firstLine(item.statement) }}</span>
                            <span v-if="item.error" class="error-line">{{ item.error }}</span>
                        </td>
                        <td class="num">{{ item.error === null ? duration(item.durationMs) : '—' }}</td>
                        <td class="num">{{ item.affectedRows === null ? '—' : count(item.affectedRows) }}</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div v-if="! trial.undone" class="trial-changes">
            <section>
                <h4><ArrowRightLeft class="icon-sm faint" />Schema changes</h4>
                <p v-if="trial.changes.length === 0" class="faint small">No table changed its structure.</p>
                <div v-for="change in trial.changes" :key="change.table" class="change">
                    <span class="badge" :class="kindClass[change.kind]">{{ change.kind }}</span>
                    <strong class="mono">{{ change.table }}</strong>
                    <ul>
                        <li v-for="detail in change.details" :key="detail" class="mono small">{{ detail }}</li>
                    </ul>
                </div>
            </section>
            <section>
                <h4><Rows3 class="icon-sm faint" />Row counts</h4>
                <p v-if="rowChanges.length === 0" class="faint small">No table has a different number of rows.</p>
                <div v-for="item in rowChanges" :key="item.table" class="row-change">
                    <strong class="mono">{{ item.table }}</strong>
                    <span class="faint small">
                        {{ count(item.savedRows ?? 0) }} → {{ count(item.currentRows ?? 0) }}
                    </span>
                    <span
                        class="badge"
                        :class="(item.currentRows ?? 0) > (item.savedRows ?? 0) ? 'success' : 'error'"
                    >
                        {{ (item.currentRows ?? 0) > (item.savedRows ?? 0) ? '+' : '−' }}{{
                            count(Math.abs((item.currentRows ?? 0) - (item.savedRows ?? 0))) }}
                    </span>
                </div>
            </section>
        </div>
    </div>
</template>

<style scoped>
.trial-progress {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 16px;
}

.spin {
    animation: spin 0.9s linear infinite;
    color: var(--accent);
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.trial-head {
    flex-wrap: wrap;
    row-gap: 8px;
}

.trial-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    padding: 12px 16px 4px;
    color: var(--text-2);
}

.success-icon {
    flex-shrink: 0;
    margin-top: 3px;
    color: var(--success);
}

.small {
    font-size: 12px;
}

.mono {
    font-family: var(--mono);
}

.trial-table {
    overflow-x: auto;
    padding: 8px 0;
}

.trial-table table {
    width: 100%;
}

.num {
    width: 1%;
    text-align: right;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.statement {
    max-width: 0;
}

.sql-line {
    display: block;
    overflow: hidden;
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.error-line {
    display: block;
    margin-top: 3px;
    color: var(--error-text);
    font-size: 12px;
    white-space: normal;
}

tr.failed td {
    background: var(--error-soft);
}

.trial-changes {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0;
    border-top: 1px solid var(--border);
}

.trial-changes section {
    min-width: 0;
    padding: 14px 16px;
}

.trial-changes section + section {
    border-left: 1px solid var(--border);
}

h4 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 10px;
    font-size: 13px;
}

.change {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
}

.change ul {
    flex-basis: 100%;
    margin: 0;
    padding-left: 18px;
    color: var(--text-2);
}

.row-change {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 8px;
}

@media (width <= 760px) {
    .trial-changes {
        grid-template-columns: 1fr;
    }

    .trial-changes section + section {
        border-top: 1px solid var(--border);
        border-left: none;
    }
}
</style>
