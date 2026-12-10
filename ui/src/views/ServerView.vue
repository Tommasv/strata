<script setup lang="ts">
import { Activity, ArrowLeft, CircleAlert, Gauge, RefreshCw, Search, SlidersHorizontal, Users } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { get, type ServerStatus, type ServerVariable, type StatusMetric } from '../api'
import { bytes, count } from '../format'
import ProcessList from '../components/ProcessList.vue'
import UserList from '../components/UserList.vue'
import { engineLabel, featuresOf, state } from '../state'

type Tab = 'status' | 'variables' | 'processes' | 'users'

type Row = {
    key: string
    name: string
    value: string
    description: string | null
    source: string | null
    defaultValue: string | null
    delta: number | null
    sub: string | null
    group: string
}

type Section = {
    name: string
    rows: Row[]
}

const route = useRoute()
const router = useRouter()
const connectionId = computed(() => String(route.params.connection))
const connection = computed(() => state.connections.find((item) => item.id === connectionId.value) ?? null)
const hasProcesses = computed(() => featuresOf(connectionId.value).processes)
const hasUsers = computed(() => featuresOf(connectionId.value).users)
const ownTab = computed(() => tab.value === 'processes' || tab.value === 'users')
const tab = computed<Tab>(() => {
    if (route.query.tab === 'variables') {
        return 'variables'
    }

    if (route.query.tab === 'users' && hasUsers.value) {
        return 'users'
    }

    return route.query.tab === 'processes' && hasProcesses.value ? 'processes' : 'status'
})
const processList = ref<InstanceType<typeof ProcessList> | null>(null)
const userList = ref<InstanceType<typeof UserList> | null>(null)
const status = ref<ServerStatus | null>(null)
const variables = ref<ServerVariable[] | null>(null)
const previous = ref<Map<string, number>>(new Map())
const filter = ref('')
const group = ref('')
const everything = ref(false)
const changedOnly = ref(false)
const loading = ref(false)
const error = ref<string | null>(null)
const refreshedAt = ref<Date | null>(null)

const root = computed(() => `/api/c/${encodeURIComponent(connectionId.value)}/server`)
const needle = computed(() => filter.value.trim().toLowerCase())

const duration = (seconds: number): string => {
    const days = Math.floor(seconds / 86400)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)

    if (days > 0) {
        return `${days} d ${hours} h`
    }

    return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`
}

const metricValue = (metric: StatusMetric): string => {
    if (metric.value === null) {
        return '—'
    }

    if (metric.kind === 'bytes') {
        return bytes(metric.value)
    }

    if (metric.kind === 'percent') {
        return `${metric.value.toFixed(metric.value >= 99.95 || metric.value === 0 ? 0 : 1)} %`
    }

    if (metric.kind === 'seconds') {
        return duration(metric.value)
    }

    if (metric.kind === 'rate') {
        return metric.value.toLocaleString('en', {
            maximumFractionDigits: metric.value < 10 ? 2 : 0,
        })
    }

    return count(metric.value)
}

const numericOf = (value: string): number | null => /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : null

const shownValue = (value: string): string => /^\d{5,}$/.test(value) ? count(Number(value)) : value

const keyOf = (group: string | null, name: string): string => `${group ?? ''}:${name}`

const isZero = (value: string): boolean => value === '' || numericOf(value) === 0

const knowsChanges = computed(() => (variables.value ?? []).some((item) => item.changed !== null))

const changedCount = computed(() => (variables.value ?? []).filter((item) => item.changed === true).length)

const nonZeroCount = computed(() => (status.value?.values ?? []).filter((item) => ! isZero(item.value)).length)

const statusRows = computed<Row[]>(() => (status.value?.values ?? []).flatMap((item) => {
    const key = keyOf(item.group, item.name)
    const before = previous.value.get(key)
    const now = numericOf(item.value)
    const delta = before === undefined || now === null || now === before ? null : now - before

    if (
        (! everything.value && isZero(item.value))
        || (changedOnly.value && delta === null)
        || (needle.value !== '' && ! item.name.toLowerCase().includes(needle.value))
    ) {
        return []
    }

    return [{
        key,
        name: item.name,
        value: item.value,
        description: null,
        source: null,
        defaultValue: null,
        delta,
        sub: null,
        group: item.group ?? 'Other',
    }]
}))

const variableRows = computed<Row[]>(() => (variables.value ?? []).flatMap((item) => {
    const [top, ...rest] = (item.category ?? 'Other').split(' / ')
    const text = `${item.name} ${item.value} ${item.description ?? ''}`.toLowerCase()

    if (
        (knowsChanges.value && ! everything.value && item.changed !== true)
        || (needle.value !== '' && ! text.includes(needle.value))
    ) {
        return []
    }

    return [{
        key: item.name,
        name: item.name,
        value: item.value,
        description: item.description,
        source: item.changed === true ? item.source : null,
        defaultValue: item.changed === true && item.defaultValue !== item.value ? item.defaultValue : null,
        delta: null,
        sub: rest.length > 0 ? rest.join(' / ') : null,
        group: top,
    }]
}))

const sections = computed<Section[]>(() => {
    const groups = new Map<string, Row[]>()

    for (const row of tab.value === 'status' ? statusRows.value : variableRows.value) {
        groups.set(row.group, [...groups.get(row.group) ?? [], row])
    }

    return [...groups.entries()].map(([name, rows]) => ({
        name,
        rows: [...rows].sort((a, b) => (a.sub ?? '').localeCompare(b.sub ?? '')),
    }))
})

const total = computed(() => sections.value.reduce((sum, section) => sum + section.rows.length, 0))

const visible = computed(() => sections.value.filter((section) => group.value === '' || section.name === group.value))

const loaded = computed(() => tab.value === 'status' ? status.value !== null : variables.value !== null)

const startsSub = (section: Section, index: number): boolean => section.rows[index].sub !== null
    && (index === 0 || section.rows[index - 1].sub !== section.rows[index].sub)

const remember = () => {
    previous.value = new Map((status.value?.values ?? []).flatMap((item) => {
        const value = numericOf(item.value)

        return value === null ? [] : [[keyOf(item.group, item.name), value]]
    }))
}

const load = async () => {
    if (tab.value === 'processes') {
        await processList.value?.load()

        return
    }

    if (tab.value === 'users') {
        await userList.value?.load()

        return
    }

    loading.value = true
    error.value = null

    try {
        if (tab.value === 'status') {
            const next = await get<ServerStatus>(`${root.value}/status`)
            remember()
            status.value = next
        } else {
            variables.value = await get<ServerVariable[]>(`${root.value}/variables`)
        }

        refreshedAt.value = new Date()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        loading.value = false
    }
}

const show = (next: Tab) => {
    void router.replace({
        query: next === 'status' ? {} : {
            tab: next,
        },
    })
}

watch(sections, () => {
    if (group.value !== '' && ! sections.value.some((section) => section.name === group.value)) {
        group.value = ''
    }
})

watch(tab, () => {
    filter.value = ''
    group.value = ''
    everything.value = false
    changedOnly.value = false
})

watch(connectionId, () => {
    status.value = null
    variables.value = null
    previous.value = new Map()
    group.value = ''
    everything.value = false
    changedOnly.value = false
})

watch([connectionId, tab], () => {
    if (! ownTab.value && ! loaded.value) {
        void load()
    }
}, {
    immediate: true,
})
</script>

<template>
    <div class="page">
        <div class="page-head">
            <RouterLink :to="`/c/${connectionId}`" class="back small">
                <ArrowLeft class="icon-sm" />{{ connection?.label ?? connectionId }}
            </RouterLink>
            <div class="title-row">
                <h1>Server</h1>
                <div class="segmented">
                    <button :class="{ active: tab === 'status' }" @click="show('status')">
                        <Gauge class="icon-sm" />Status
                    </button>
                    <button :class="{ active: tab === 'variables' }" @click="show('variables')">
                        <SlidersHorizontal class="icon-sm" />Variables
                    </button>
                    <button v-if="hasProcesses" :class="{ active: tab === 'processes' }" @click="show('processes')">
                        <Activity class="icon-sm" />Processes
                    </button>
                    <button v-if="hasUsers" :class="{ active: tab === 'users' }" @click="show('users')">
                        <Users class="icon-sm" />Users
                    </button>
                </div>
                <span class="spacer" />
                <span v-if="refreshedAt" class="faint small">Updated {{ refreshedAt.toLocaleTimeString() }}</span>
                <button class="btn" :disabled="loading" @click="load">
                    <RefreshCw class="icon-sm" :class="{ spinning: loading }" />Refresh
                </button>
            </div>
            <p class="muted">
                {{ engineLabel(connectionId) }} ·
                {{ tab === 'status'
                    ? 'counters since the server started, refresh to see what changed'
                    : tab === 'variables'
                        ? 'global settings in effect right now, read-only'
                        : tab === 'users'
                            ? 'accounts that can log in and the databases they may read or change'
                            : 'connections and the statements they run right now, with the locks they wait for' }}
            </p>
        </div>

        <ProcessList
            v-if="tab === 'processes'"
            ref="processList"
            :connection="connectionId"
            :writable="connection?.mode === 'readWrite'"
            @refreshed="refreshedAt = $event"
        />

        <UserList
            v-else-if="tab === 'users'"
            ref="userList"
            :connection="connectionId"
            :writable="connection?.mode === 'readWrite'"
            @refreshed="refreshedAt = $event"
        />

        <div v-else-if="error" class="callout error">{{ error }}</div>

        <template v-if="tab === 'status'">
            <div v-if="status === null && ! error" class="metrics">
                <div v-for="index in 8" :key="index" class="card metric skeleton" />
            </div>
            <div v-else-if="status && status.metrics.length > 0" class="metrics">
                <div v-for="metric in status.metrics" :key="metric.key" class="card metric">
                    <span class="label">
                        {{ metric.label }}
                        <CircleAlert v-if="metric.warning" class="icon-sm warn" />
                    </span>
                    <span class="value" :class="{ warn: metric.warning }">{{ metricValue(metric) }}</span>
                    <span v-if="metric.detail" class="faint small">{{ metric.detail }}</span>
                </div>
            </div>
        </template>

        <template v-if="ownTab" />
        <div v-else-if="tab === 'status' && status && status.values.length === 0" class="card empty-state">
            <span class="empty-icon"><Gauge class="icon" /></span>
            <h3>No server status</h3>
            <p>SQLite runs inside Strata, so there is no server keeping counters.</p>
        </div>

        <div v-else-if="loaded || ! error" class="browser">
            <aside class="card side">
                <div class="side-tools">
                    <label class="search-field">
                        <Search class="icon-sm icon" />
                        <input
                            v-model="filter"
                            class="input"
                            :placeholder="tab === 'status' ? 'Filter by name' : 'Name, value or description'"
                        >
                    </label>
                    <div v-if="tab === 'status'" class="segmented scope">
                        <button :class="{ active: ! everything }" @click="everything = false">
                            Non-zero <span class="faint">{{ count(nonZeroCount) }}</span>
                        </button>
                        <button :class="{ active: everything }" @click="everything = true">
                            All <span class="faint">{{ count(status?.values.length ?? 0) }}</span>
                        </button>
                    </div>
                    <div v-else-if="knowsChanges" class="segmented scope">
                        <button :class="{ active: ! everything }" @click="everything = false">
                            Changed <span class="faint">{{ count(changedCount) }}</span>
                        </button>
                        <button :class="{ active: everything }" @click="everything = true">
                            All <span class="faint">{{ count(variables?.length ?? 0) }}</span>
                        </button>
                    </div>
                    <label v-if="tab === 'status' && previous.size > 0" class="check small">
                        <input v-model="changedOnly" type="checkbox">Changed since last refresh
                    </label>
                </div>
                <nav v-if="loaded" class="groups" aria-label="Groups">
                    <button class="item" :class="{ active: group === '' }" @click="group = ''">
                        <span>All groups</span>
                        <span class="item-count">{{ count(total) }}</span>
                    </button>
                    <button
                        v-for="section in sections"
                        :key="section.name"
                        class="item"
                        :class="{ active: group === section.name }"
                        @click="group = section.name"
                    >
                        <span>{{ section.name }}</span>
                        <span class="item-count">{{ count(section.rows.length) }}</span>
                    </button>
                </nav>
                <div v-else class="groups">
                    <div v-for="index in 6" :key="index" class="skeleton line" />
                </div>
            </aside>

            <div class="sections">
                <div v-if="! loaded" class="card card-body skeletons">
                    <div v-for="index in 8" :key="index" class="skeleton line" />
                </div>
                <div v-else-if="total === 0" class="card empty-state">
                    <span class="empty-icon"><Search class="icon" /></span>
                    <h3>Nothing to show</h3>
                    <p v-if="needle !== ''">No {{ tab === 'status' ? 'value' : 'variable' }} matches the filter.</p>
                    <p v-else-if="changedOnly">Nothing changed since the last refresh.</p>
                    <p v-else-if="tab === 'variables'">Every variable has its default value.</p>
                    <p v-else>Every counter is still zero.</p>
                    <button v-if="! everything && needle === ''" class="btn" @click="everything = true">
                        Show all
                    </button>
                </div>
                <section v-for="section in visible" v-else :key="section.name" class="card">
                    <div class="card-head">
                        <h3>{{ section.name }}</h3>
                        <span class="badge">{{ count(section.rows.length) }}</span>
                    </div>
                    <table class="data-table values">
                        <tbody>
                            <template v-for="(row, index) in section.rows" :key="row.key">
                                <tr v-if="startsSub(section, index)" class="sub-row">
                                    <th colspan="2">{{ row.sub }}</th>
                                </tr>
                                <tr>
                                    <td class="name">
                                        <span class="mono">{{ row.name }}</span>
                                        <span v-if="row.description" class="faint small description">
                                            {{ row.description }}
                                        </span>
                                    </td>
                                    <td class="value-cell">
                                        <span class="mono">
                                            <span v-if="row.value === ''" class="faint">empty</span>
                                            <template v-else>{{ shownValue(row.value) }}</template>
                                        </span>
                                        <span
                                            v-if="row.delta !== null"
                                            class="delta mono"
                                            :class="{ down: row.delta < 0 }"
                                        >
                                            {{ row.delta > 0 ? '+' : '' }}{{ count(row.delta) }}
                                        </span>
                                        <span v-if="row.source || row.defaultValue !== null" class="origin">
                                            <span v-if="row.source" class="badge accent">{{ row.source }}</span>
                                            <span v-if="row.defaultValue !== null" class="faint small">
                                                default <span class="mono">{{ row.defaultValue || 'empty' }}</span>
                                            </span>
                                        </span>
                                    </td>
                                </tr>
                            </template>
                        </tbody>
                    </table>
                </section>
            </div>
        </div>
    </div>
</template>

<style scoped>
.page-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.page-head p {
    margin: 0;
}

.back {
    display: inline-flex;
    align-self: flex-start;
    align-items: center;
    gap: 4px;
    color: var(--muted);
}

.title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
}

.title-row h1 {
    font-size: 21px;
    font-weight: 650;
}

.segmented button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.metrics {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
    gap: 12px;
}

.metric {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-height: 98px;
    padding: 14px 16px;
}

.metric.skeleton {
    border-radius: 12px;
}

.metric .label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
}

.metric .value {
    font-size: 22px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.warn {
    color: var(--warning-text);
}

.small {
    font-size: 12px;
}

.browser {
    display: grid;
    grid-template-columns: minmax(230px, 270px) minmax(0, 1fr);
    gap: 16px;
    align-items: start;
}

.side {
    position: sticky;
    top: 16px;
}

.side-tools {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border-bottom: 1px solid var(--border);
}

.side-tools .search-field,
.side-tools .input {
    width: 100%;
}

.scope {
    display: flex;
}

.scope button {
    flex: 1;
    justify-content: center;
}

.check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-2);
    cursor: pointer;
}

.groups {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: calc(100vh - 260px);
    padding: 8px;
    overflow: auto;
}

.item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 7px 10px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
}

.item:hover {
    background: var(--hover);
}

.item.active {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.item-count {
    color: var(--faint);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.item.active .item-count {
    color: var(--accent-text);
}

.sections {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
}

.values td {
    height: auto;
    padding-top: 8px;
    padding-bottom: 8px;
    vertical-align: top;
}

.values .name {
    width: 46%;
}

.description {
    display: block;
    margin-top: 2px;
    line-height: 1.4;
}

.value-cell {
    word-break: break-all;
}

.origin {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 4px;
    word-break: normal;
}

.sub-row th {
    padding: 12px 16px 6px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-align: left;
    text-transform: uppercase;
}

.delta {
    display: inline-block;
    margin-left: 8px;
    padding: 0 6px;
    border-radius: 6px;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: 11.5px;
}

.delta.down {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.spinning {
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.skeleton.line {
    height: 22px;
    border-radius: 6px;
}

@media (width <= 900px) {
    .browser {
        grid-template-columns: minmax(0, 1fr);
    }

    .side {
        position: static;
    }

    .groups {
        flex-flow: row wrap;
        max-height: none;
    }

    .item {
        width: auto;
        border: 1px solid var(--border);
        border-radius: 999px;
    }

    .values .name {
        width: 50%;
    }
}

@media (width <= 560px) {
    .metrics {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
    }

    .metric {
        min-height: 0;
    }

    .groups {
        flex-wrap: nowrap;
        overflow-x: auto;
        scrollbar-width: none;
    }

    .item {
        flex-shrink: 0;
    }

    .values tr {
        display: flex;
        flex-direction: column;
        border-bottom: 1px solid var(--border);
    }

    .values td {
        height: auto;
        border-bottom: none;
    }

    .values .name {
        width: auto;
        padding-top: 10px;
    }

    .values .value-cell {
        padding-top: 4px;
        padding-bottom: 10px;
    }
}
</style>
