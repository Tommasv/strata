<script setup lang="ts">
import { ChevronDown, CircleAlert, Gauge, Lightbulb, PenLine, RotateCcw, Star } from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
    base,
    get,
    post,
    setDraft,
    type CheckedQuery,
    type QueryCheck,
    type QueryMeasurement,
    type QueryVerdict,
} from '../api'
import { count, dateTime, relativeTime } from '../format'

const props = defineProps<{
    connection: string
    database: string
    writable: boolean
    busy: boolean
}>()

const emit = defineEmits<{
    restore: [id: string]
}>()

const router = useRouter()
const root = base(props.connection, props.database)
const check = ref<QueryCheck | null>(null)
const measuring = ref<'baseline' | 'compare' | null>(null)
const error = ref<string | null>(null)
const showCandidates = ref(false)
const showUnchanged = ref(false)

const verdicts: Record<QueryVerdict, {
    label: string
    class: string
}> = {
    broken: {
        label: 'fails now',
        class: 'error',
    },
    slower: {
        label: 'slower',
        class: 'error',
    },
    plan: {
        label: 'worse plan',
        class: 'warning',
    },
    failing: {
        label: 'failed before too',
        class: '',
    },
    fixed: {
        label: 'works now',
        class: 'success',
    },
    faster: {
        label: 'faster',
        class: 'success',
    },
    same: {
        label: 'same',
        class: '',
    },
}

const report = computed(() => check.value?.report ?? null)
const changed = computed(() => report.value?.queries.filter((query) => query.verdict !== 'same') ?? [])
const unchanged = computed(() => report.value?.queries.filter((query) => query.verdict === 'same') ?? [])
const improved = computed(() => changed.value.filter((query) => query.verdict === 'faster'
    || query.verdict === 'fixed').length)
const measuredCount = computed(() => check.value?.baseline?.queries.length ?? 0)

const duration = (measurement: QueryMeasurement): string => {
    if (measurement.error !== null || measurement.durationMs === null) {
        return '—'
    }

    if (measurement.durationMs < 1) {
        return '< 1 ms'
    }

    return measurement.durationMs >= 1000
        ? `${(measurement.durationMs / 1000).toFixed(2)} s`
        : `${measurement.durationMs} ms`
}

const change = (query: CheckedQuery): string => {
    if (query.verdict === 'broken' || query.verdict === 'failing') {
        return query.after.error ?? ''
    }

    if (query.verdict === 'fixed') {
        return `failed before: ${query.before.error ?? ''}`
    }

    if (query.ratio === null || query.verdict === 'same' || query.verdict === 'plan') {
        return ''
    }

    return query.verdict === 'faster'
        ? `${Math.round((1 / Math.max(query.ratio, 0.01)) * 10) / 10}× faster`
        : `${query.ratio}× slower`
}

const load = async () => {
    try {
        check.value = await get<QueryCheck>(`${root}/query-check`)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const measureBaseline = async () => {
    error.value = null
    measuring.value = 'baseline'

    try {
        await post(`${root}/query-check/baseline`)
        showUnchanged.value = false
        await load()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        measuring.value = null
    }
}

const compare = async () => {
    error.value = null
    measuring.value = 'compare'

    try {
        await post(`${root}/query-check/compare`)
        await load()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        measuring.value = null
    }
}

const openInEditor = async (sql: string) => {
    setDraft(props.connection, props.database, sql)
    await router.push(`/c/${encodeURIComponent(props.connection)}/db/${encodeURIComponent(props.database)}/query`)
}

onMounted(load)

defineExpose({
    load,
})
</script>

<template>
    <div v-if="check" class="card query-check">
        <div class="card-head">
            <Gauge class="icon-sm faint" />
            <h3>Query check</h3>
            <span v-if="check.baseline" class="badge">{{ measuredCount }} measured</span>
            <span class="spacer" />
            <span v-if="check.baseline" class="faint small">
                before: {{ relativeTime(check.baseline.createdAt) }}
            </span>
        </div>

        <div v-if="error" class="callout error inset"><CircleAlert class="icon" />{{ error }}</div>

        <div v-if="measuring" class="measuring">
            <span class="spinner" />
            <span>
                {{ measuring === 'baseline' ? 'Measuring' : 'Measuring again' }}
                {{ measuring === 'baseline' ? check.candidates.length : measuredCount }} queries
                in read-only transactions…
            </span>
        </div>

        <template v-else-if="! check.baseline">
            <div class="intro-block">
                <p>
                    Measure the queries your application runs before a migration, then check them again after it.
                    Strata tells you which got slower, use a worse plan or fail, and suggests an index.
                </p>
                <p v-if="check.candidates.length === 0" class="faint small">
                    Nothing to measure yet. Run some SELECT queries on {{ database }} in the query editor or star
                    them, or give your own with
                    <code>strata check {{ database }} --baseline --queries queries.sql</code>.
                </p>
                <template v-else>
                    <button class="link-button small" @click="showCandidates = ! showCandidates">
                        <ChevronDown class="icon-sm" :class="{ open: showCandidates }" />
                        {{ check.candidates.length }} {{ check.candidates.length === 1 ? 'query' : 'queries' }}
                        from favourites and history
                    </button>
                    <ul v-if="showCandidates" class="candidates">
                        <li v-for="candidate in check.candidates" :key="candidate.sql">
                            <span class="mark">
                                <Star v-if="candidate.source === 'favorite'" class="icon-sm favorite" />
                            </span>
                            <code>{{ candidate.sql }}</code>
                        </li>
                    </ul>
                </template>
                <p v-if="props.writable && check.candidates.length > 0" class="faint small">
                    Save a state above first, so you can go back if the migration goes wrong.
                </p>
            </div>
            <div class="actions">
                <button
                    class="btn primary"
                    :disabled="check.candidates.length === 0 || props.busy"
                    @click="measureBaseline"
                >
                    <Gauge class="icon-sm" />Measure before migration
                </button>
            </div>
        </template>

        <template v-else>
            <div v-if="! report" class="intro-block">
                <p>
                    {{ measuredCount }} {{ measuredCount === 1 ? 'query was' : 'queries were' }} measured
                    {{ dateTime(check.baseline.createdAt) }}. Run the migration, then check them again.
                </p>
                <button class="link-button small" @click="showCandidates = ! showCandidates">
                    <ChevronDown class="icon-sm" :class="{ open: showCandidates }" />
                    Measured times
                </button>
                <ul v-if="showCandidates" class="candidates">
                    <li v-for="query in check.baseline.queries" :key="query.sql">
                        <span class="time faint small">{{ query.error === null ? duration(query) : 'fails' }}</span>
                        <code :title="query.error ?? query.sql">{{ query.sql }}</code>
                    </li>
                </ul>
                <p v-if="props.writable && ! check.stateBefore" class="faint small">
                    No state of {{ database }} was saved before the measurement, so there is nothing to go back to.
                </p>
            </div>

            <template v-else>
                <div class="summary" :class="{ bad: report.regressions > 0 }">
                    <span v-if="report.regressions > 0" class="badge error">
                        {{ report.regressions }} {{ report.regressions === 1 ? 'query got' : 'queries got' }} worse
                    </span>
                    <span v-else class="badge success">No query got worse</span>
                    <span class="faint small">
                        {{ count(report.queries.length) }} checked {{ relativeTime(report.checkedAt) }}
                        <template v-if="improved > 0"> · {{ improved }} faster</template>
                        · {{ unchanged.length }} unchanged · slower means {{ report.threshold }}× and
                        {{ report.minMs }} ms more
                    </span>
                </div>

                <div
                    v-if="report.regressions > 0 && check.stateBefore && props.writable"
                    class="callout warning inset"
                >
                    <CircleAlert class="icon" />
                    <span class="grow">
                        The state <strong>{{ check.stateBefore.name }}</strong> was saved
                        {{ relativeTime(check.stateBefore.createdAt) }}, before the measurement.
                    </span>
                    <button class="btn" :disabled="props.busy" @click="emit('restore', check.stateBefore.id)">
                        <RotateCcw class="icon-sm" />Back to before
                    </button>
                </div>

                <div v-if="changed.length > 0" class="checked-scroll">
                    <table class="data-table checked">
                        <thead>
                            <tr>
                                <th>Query</th>
                                <th class="num">Before</th>
                                <th class="num">After</th>
                                <th>Change</th>
                                <th />
                            </tr>
                        </thead>
                        <tbody>
                            <template v-for="query in changed" :key="query.sql">
                                <tr class="checked-row" :class="{ 'has-advice': query.advice }">
                                    <td class="query-td">
                                        <div class="query-cell">
                                            <span class="badge" :class="verdicts[query.verdict].class">
                                                {{ verdicts[query.verdict].label }}
                                            </span>
                                            <code class="sql" :title="query.sql">{{ query.sql }}</code>
                                        </div>
                                    </td>
                                    <td class="num nowrap before-td">{{ duration(query.before) }}</td>
                                    <td class="num nowrap after-td">{{ duration(query.after) }}</td>
                                    <td class="change-td">
                                        <div class="change">
                                            <span v-if="change(query)">{{ change(query) }}</span>
                                            <span v-for="item in query.planChanges" :key="item" class="plan">
                                                {{ item }}
                                            </span>
                                        </div>
                                    </td>
                                    <td class="num open-td">
                                        <button
                                            class="btn ghost small"
                                            title="Open in the query editor, where the advisor can try an index"
                                            @click="openInEditor(query.sql)"
                                        >
                                            <PenLine class="icon-sm" />Editor
                                        </button>
                                    </td>
                                </tr>
                                <tr v-if="query.advice" class="advice-row">
                                    <td colspan="5">
                                        <div class="advice">
                                            <Lightbulb class="icon-sm advice-icon" />
                                            <div class="advice-text">
                                                <span class="advice-title">{{ query.advice.title }}</span>
                                                <code v-if="query.advice.indexSql" class="advice-sql">{{
                                                    query.advice.indexSql }}</code>
                                                <span v-if="query.advice.indexSql" class="faint small">
                                                    Open the query in the editor to measure this index on a copy
                                                    before you add it.
                                                </span>
                                            </div>
                                        </div>
                                    </td>
                                </tr>
                            </template>
                        </tbody>
                    </table>
                </div>

                <div v-if="unchanged.length > 0" class="more">
                    <button class="link-button small" @click="showUnchanged = ! showUnchanged">
                        <ChevronDown class="icon-sm" :class="{ open: showUnchanged }" />
                        {{ unchanged.length }} unchanged {{ unchanged.length === 1 ? 'query' : 'queries' }}
                    </button>
                    <ul v-if="showUnchanged" class="candidates">
                        <li v-for="query in unchanged" :key="query.sql">
                            <span class="time faint small">
                                {{ duration(query.before) }} → {{ duration(query.after) }}
                            </span>
                            <code>{{ query.sql }}</code>
                        </li>
                    </ul>
                </div>
            </template>

            <div class="actions">
                <button class="btn primary" :disabled="props.busy" @click="compare">
                    <Gauge class="icon-sm" />{{ report ? 'Check again' : 'Check after migration' }}
                </button>
                <button class="btn ghost" :disabled="props.busy" @click="measureBaseline">
                    Measure again as before
                </button>
                <span class="faint small cli">
                    In scripts: <code>strata check {{ database }}</code> exits with 1 when a query got worse.
                </span>
            </div>
        </template>
    </div>
</template>

<style scoped>
.small {
    font-size: 12px;
}

.grow {
    flex: 1;
}

.nowrap {
    white-space: nowrap;
}

.inset {
    margin: 12px 16px 0;
}

.intro-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 16px 0;
}

.intro-block p {
    margin: 0;
    max-width: 760px;
}

.measuring {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 16px;
    color: var(--muted);
}

.spinner {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    border: 2px solid var(--accent-soft);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.link-button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    align-self: flex-start;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    cursor: pointer;
}

.link-button.small {
    font-size: 12.5px;
}

.link-button .icon-sm {
    transition: transform 0.15s;
    transform: rotate(-90deg);
}

.link-button .icon-sm.open {
    transform: none;
}

.candidates {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 260px;
    margin: 0;
    padding: 0;
    overflow: auto;
    list-style: none;
}

.candidates li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.candidates code {
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.mark {
    display: inline-flex;
    flex-shrink: 0;
    width: 14px;
}

.favorite {
    color: var(--warning-text);
}

.time {
    flex-shrink: 0;
    min-width: 96px;
    white-space: nowrap;
}

.actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 14px 16px;
}

.cli {
    margin-left: auto;
}

.summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 12px 16px 0;
}

.checked-scroll {
    overflow-x: auto;
}

.checked {
    margin-top: 12px;
}

.checked td {
    padding-top: 10px;
    padding-bottom: 10px;
    vertical-align: top;
}

.query-cell {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    min-width: 240px;
    max-width: 560px;
}

.sql {
    display: -webkit-box;
    overflow: hidden;
    font-size: 12px;
    line-height: 1.5;
    word-break: break-word;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
}

.change {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 150px;
    font-size: 12.5px;
}

.plan {
    color: var(--warning-text);
}

tr.has-advice td {
    border-bottom: 0;
}

.advice-row td {
    padding-top: 0;
}

.data-table tbody tr.advice-row:hover td {
    background: transparent;
}

.advice {
    display: flex;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--subtle);
}

.advice-icon {
    flex-shrink: 0;
    margin-top: 1px;
    color: var(--accent-text);
}

.advice-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    min-width: 0;
}

.advice-title {
    font-size: 12.5px;
    font-weight: 600;
}

.advice-sql {
    max-width: 100%;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    font-size: 12px;
    word-break: break-word;
}

.more {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 16px 0;
}

@media (width <= 600px) {
    .cli {
        margin-left: 0;
        flex-basis: 100%;
    }

    .actions .btn {
        flex: 1 1 100%;
        justify-content: center;
    }

    .inset.callout {
        flex-wrap: wrap;
    }

    .inset.callout .btn {
        flex: 1 1 100%;
        justify-content: center;
    }

    .checked,
    .checked tbody,
    .checked tr,
    .checked td {
        display: block;
    }

    .checked thead {
        display: none;
    }

    .checked tr.checked-row {
        display: grid;
        grid-template-columns: auto auto 1fr;
        align-items: center;
        gap: 6px 14px;
        padding: 12px 16px;
        border-top: 1px solid var(--border);
    }

    .checked tr.checked-row td,
    .checked tr.advice-row td {
        height: auto;
        padding: 0;
        border: 0;
        text-align: left;
    }

    .checked .query-td,
    .checked .change-td {
        grid-column: 1 / -1;
    }

    .checked .before-td::before {
        content: 'Before ';
        color: var(--faint);
    }

    .checked .after-td::before {
        content: 'After ';
        color: var(--faint);
    }

    .checked .open-td {
        justify-self: end;
    }

    .checked .change-td {
        order: 1;
    }

    .checked tr.advice-row td {
        padding: 0 16px 12px;
    }

    .query-cell,
    .change {
        min-width: 0;
        max-width: none;
    }
}
</style>
