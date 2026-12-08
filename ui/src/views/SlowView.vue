<script setup lang="ts">
import {
    ChevronDown,
    ChevronRight,
    CircleAlert,
    CircleCheck,
    FileText,
    Flag,
    Gauge,
    History,
    Pause,
    Play,
    Power,
    RefreshCw,
    Server,
    Sparkles,
    SquareTerminal,
    Trash2,
} from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
    base,
    get,
    post,
    setDraft,
    uploadFile,
    type AdvisorReport,
    type SlowGroup,
    type SlowLogFile,
    type SlowLogStatus,
} from '../api'
import AdvisorPanel from '../components/AdvisorPanel.vue'
import CompareCard from '../components/CompareCard.vue'
import IndexHealthCard from '../components/IndexHealthCard.vue'
import { askConfirmation } from '../confirm'
import { bytes, count } from '../format'

const props = defineProps<{
    writable: boolean
}>()

type CollectStatus = {
    enabled: boolean
    thresholdMs: number | null
    enabledAt: string | null
    source: 'performance_schema' | 'slow-log' | null
    lastHarvestAt: string | null
    error: string | null
    overflow: boolean
    canEnable: boolean
    notice: string
    collectedFrom: string | null
    collectedTo: string | null
}

type CollectedGroup = SlowGroup & {
    hash: string
    firstSeen: string
    keys: string[] | null
}

type Marker = {
    id: number
    at: string
    label: string
}

type Collected = {
    status: CollectStatus
    groups: CollectedGroup[]
    markers: Marker[]
}

type Check = {
    state: 'running' | 'done' | 'skipped' | 'failed'
    report: AdvisorReport | null
    message: string | null
    label: string | null
}

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const root = `/api/c/${encodeURIComponent(connection)}`
const source = ref<'server' | 'file' | 'collected'>('server')
const collected = ref<Collected | null>(null)
const canCollect = ref(false)
const hours = ref(24)
const collectThreshold = ref(10)
const markLabel = ref('')
const marking = ref(false)
const healthKey = ref(0)
const status = ref<SlowLogStatus | null>(null)
const file = ref<SlowLogFile | null>(null)
const fileName = ref<string | null>(null)
const onlyThis = ref(true)
const threshold = ref(100)
const minutes = ref(10)
const busy = ref(false)
const error = ref<string | null>(null)
const expanded = ref<string | null>(null)
const checks = ref(new Map<string, Check>())
const checking = ref(false)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

const keyOf = (group: SlowGroup) => `${group.database ?? ''}\u0000${group.pattern}`
const allGroups = computed((): SlowGroup[] => {
    if (source.value === 'collected') {
        return collected.value?.groups ?? []
    }

    return (source.value === 'server' ? status.value?.groups : file.value?.groups) ?? []
})
const groups = computed(() => allGroups.value.filter((group) => source.value === 'collected' || ! onlyThis.value
    || group.database === null || group.database === database))
const collecting = computed(() => collected.value?.status.enabled === true)
const keysOf = (group: SlowGroup): string[] | null => 'keys' in group ? (group as CollectedGroup).keys : null
const totalTime = computed(() => groups.value.reduce((total, group) => total + group.totalMs, 0))
const totalCount = computed(() => groups.value.reduce((total, group) => total + group.count, 0))
const hasRows = computed(() => groups.value.some((group) => group.rowsExamined !== null))
const heaviest = computed(() => Math.max(...groups.value.map((group) => group.totalMs), 1))
const remaining = computed(() => {
    if (status.value?.stopsAt === null || status.value?.stopsAt === undefined) {
        return ''
    }

    const seconds = Math.max(0, Math.round((new Date(status.value.stopsAt).getTime() - now.value) / 1000))

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})
const explainable = /^\s*(\(\s*)*(select|with|update|delete)\b/i

const duration = (ms: number): string => {
    if (ms >= 60000) {
        return `${(ms / 60000).toFixed(1)} min`
    }

    if (ms >= 1000) {
        return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 2)} s`
    }

    return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`
}

const thresholdLabel = (ms: number): string => ms === 0 ? 'every query' : `slower than ${duration(ms)}`

const clock = (value: string): string => new Date(value).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
})

const sourceLabel = (value: CollectStatus['source']): string => value === 'performance_schema'
    ? 'performance_schema'
    : 'slow query log'

const moment = (value: string): string => new Date(value).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
})

const collectRoot = `${base(connection, database)}/query-stats`

const loadCollected = async (): Promise<boolean> => {
    const from = new Date(Date.now() - hours.value * 3600000).toISOString()

    try {
        collected.value = await get<Collected>(`${collectRoot}?from=${encodeURIComponent(from)}`)

        return true
    } catch (failure) {
        if (source.value === 'collected') {
            error.value = (failure as Error).message
        }

        return false
    }
}

const turnOn = async () => {
    error.value = null

    if (collected.value?.status.source !== 'performance_schema') {
        const answer = await askConfirmation({
            title: `Collect the queries of ${database}?`,
            message: collected.value?.status.notice ?? '',
            action: 'Start collecting',
        })

        if (answer === null) {
            return
        }
    }

    busy.value = true

    try {
        await post(`${collectRoot}/enable`, {
            thresholdMs: collectThreshold.value,
            confirmed: true,
        })
        await loadCollected()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const turnOff = async (forget: boolean) => {
    if (forget) {
        const answer = await askConfirmation({
            title: `Delete the collected queries of ${database}?`,
            message: 'Collecting stops and Strata deletes every query and change marker it collected for this '
                + 'database. The database itself is not touched.',
            action: 'Delete collected data',
        })

        if (answer === null) {
            return
        }
    }

    busy.value = true
    error.value = null

    try {
        await post(`${collectRoot}/disable`, {
            forget,
        })
        await loadCollected()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const collectNow = async () => {
    busy.value = true
    error.value = null

    try {
        await post(`${collectRoot}/harvest`)
        await loadCollected()
        checks.value = new Map()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const addMarker = async (label: string) => {
    marking.value = true

    try {
        await post(`${collectRoot}/markers`, {
            label,
        })
        markLabel.value = ''
        await loadCollected()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        marking.value = false
    }
}

const indexChanged = async (what: string, table: string, indexName: string) => {
    healthKey.value++

    if (collecting.value) {
        await addMarker(`${what} ${indexName} on ${table}`)
    }
}

const chooseSource = async (value: 'server' | 'file' | 'collected') => {
    source.value = value
    error.value = null
    expanded.value = null

    if (value === 'collected') {
        await loadCollected()
    }
}

const refresh = async () => {
    now.value = Date.now()

    try {
        status.value = await get<SlowLogStatus>(`${root}/slow`)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const start = async () => {
    error.value = null

    if (status.value?.startNotice) {
        const answer = await askConfirmation({
            title: 'Start recording slow queries?',
            message: status.value.startNotice,
            action: 'Start recording',
        })

        if (answer === null) {
            return
        }
    }

    busy.value = true

    try {
        status.value = {
            ...await post<SlowLogStatus>(`${root}/slow/start`, {
                minutes: minutes.value,
                thresholdMs: threshold.value,
                confirmed: true,
            }),
            startNotice: status.value?.startNotice ?? null,
        }
        checks.value = new Map()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const stop = async () => {
    busy.value = true

    try {
        await post(`${root}/slow/stop`)
        await refresh()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const openFile = async (event: Event) => {
    const picked = (event.target as HTMLInputElement).files?.[0] ?? null

    if (picked === null) {
        return
    }

    busy.value = true
    error.value = null
    fileName.value = `${picked.name} · ${bytes(picked.size)}`

    try {
        file.value = await post<SlowLogFile>(`${root}/slow/file`, undefined, {
            'x-strata-upload': await uploadFile(picked, () => undefined),
        })
        checks.value = new Map()

        if (file.value.format === null) {
            error.value = 'No slow queries found. Open a MariaDB slow query log or a PostgreSQL log written '
                + 'with log_min_duration_statement.'
        }
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const check = async (group: SlowGroup): Promise<void> => {
    const key = keyOf(group)
    const target = group.database ?? database

    if (! explainable.test(group.sample)) {
        checks.value.set(key, {
            state: 'skipped',
            report: null,
            message: 'Only SELECT, UPDATE and DELETE can be explained',
            label: 'not explainable',
        })

        return
    }

    if (/\$\d+/.test(group.sample)) {
        checks.value.set(key, {
            state: 'skipped',
            report: null,
            message: 'The statement has $n parameters; open it in the editor and fill in values',
            label: 'needs values',
        })

        return
    }

    checks.value.set(key, {
        state: 'running',
        report: null,
        message: null,
        label: null,
    })

    try {
        const report = await post<AdvisorReport>(`${base(connection, target)}/advisor`, {
            sql: group.sample,
            analyze: false,
        })
        checks.value.set(key, {
            state: 'done',
            report,
            message: null,
            label: null,
        })
    } catch (failure) {
        checks.value.set(key, {
            state: 'failed',
            report: null,
            message: (failure as Error).message,
            label: 'failed',
        })
    }
}

const checkTop = async () => {
    checking.value = true

    for (const group of groups.value.slice(0, 15)) {
        await check(group)
    }

    checking.value = false
}

const toggle = async (group: SlowGroup) => {
    const key = keyOf(group)
    expanded.value = expanded.value === key ? null : key

    if (expanded.value === key && ! checks.value.has(key)) {
        await check(group)
    }
}

const openInEditor = async (group: SlowGroup) => {
    const target = group.database ?? database
    setDraft(connection, target, group.sample)
    await router.push(`/c/${connection}/db/${target}/query`)
}

const findingsOf = (group: SlowGroup) => {
    const report = checks.value.get(keyOf(group))?.report

    if (report === null || report === undefined) {
        return null
    }

    const counted = report.findings.filter((finding) => finding.severity !== 'info')

    return {
        high: counted.filter((finding) => finding.severity === 'high').length,
        medium: counted.filter((finding) => finding.severity === 'medium').length,
        low: counted.filter((finding) => finding.severity === 'low').length,
        total: counted.length,
    }
}

let ticks = 0

onMounted(async () => {
    await refresh()
    canCollect.value = await loadCollected()

    if (collecting.value) {
        source.value = 'collected'
    }

    timer = setInterval(() => {
        now.value = Date.now()
        ticks++

        if (source.value === 'server' && status.value?.recording) {
            void refresh()
        }

        if (source.value === 'collected' && collecting.value && ticks % 20 === 0) {
            void loadCollected()
        }
    }, 3000)
})

onBeforeUnmount(() => {
    if (timer !== null) {
        clearInterval(timer)
    }
})
</script>

<template>
    <div class="page">
        <div class="card head">
            <span class="head-icon" :class="{ on: status?.recording || collecting }"><Gauge class="icon" /></span>
            <div class="head-text">
                <h3>{{ status?.recording ? 'Recording slow queries' : 'Find the queries that cost the most time' }}</h3>
                <p v-if="source === 'server'" class="muted small">{{ status?.description }}</p>
                <p v-else-if="source === 'file'" class="muted small">
                    Open a MariaDB slow query log or a PostgreSQL log with durations (log_min_duration_statement),
                    also as .gz or .zst. The file is read on the fly and not stored.
                </p>
                <p v-else class="muted small">
                    Strata collects the queries of {{ database }} in the background, keeps them for 30 days and shows
                    which shapes cost the most time, which indexes they use and what changed after a change.
                </p>
            </div>
            <div class="segmented">
                <button :class="{ active: source === 'server' }" @click="chooseSource('server')">
                    <Server class="icon-sm" />Server
                </button>
                <button :class="{ active: source === 'file' }" @click="chooseSource('file')">
                    <FileText class="icon-sm" />Log file
                </button>
                <button
                    v-if="canCollect"
                    :class="{ active: source === 'collected' }"
                    @click="chooseSource('collected')"
                >
                    <History class="icon-sm" />Collected
                </button>
            </div>
        </div>

        <div v-if="source === 'server'" class="card controls">
            <template v-if="status?.recording">
                <span class="badge success">recording · stops in {{ remaining }}</span>
                <span class="faint small">{{ thresholdLabel(status.thresholdMs ?? 0) }}</span>
                <span class="spacer" />
                <button class="btn" :disabled="busy" @click="stop"><Pause class="icon-sm" />Stop</button>
            </template>
            <template v-else>
                <label class="control">
                    <span class="faint small">Slower than</span>
                    <span class="select">
                        <select v-model.number="threshold">
                            <option :value="0">every query</option>
                            <option :value="10">10 ms</option>
                            <option :value="100">100 ms</option>
                            <option :value="500">500 ms</option>
                            <option :value="1000">1 s</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                </label>
                <label class="control">
                    <span class="faint small">for</span>
                    <span class="select">
                        <select v-model.number="minutes">
                            <option :value="5">5 minutes</option>
                            <option :value="10">10 minutes</option>
                            <option :value="30">30 minutes</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                </label>
                <span v-if="status?.finishedAt" class="faint small">
                    Last recording ended {{ clock(status.finishedAt) }}
                </span>
                <span class="spacer" />
                <button class="btn primary" :disabled="busy || ! status?.canRecord" @click="start">
                    <Play class="icon-sm" />{{ status?.finishedAt ? 'Record again' : 'Start recording' }}
                </button>
            </template>
        </div>
        <div v-else-if="source === 'collected'" class="card controls">
            <template v-if="collecting && collected">
                <span class="badge success">collecting · {{ thresholdLabel(collected.status.thresholdMs ?? 0) }}</span>
                <span class="faint small">
                    {{ sourceLabel(collected.status.source) }}
                    <template v-if="collected.status.lastHarvestAt">
                        · read {{ clock(collected.status.lastHarvestAt) }}
                    </template>
                </span>
            </template>
            <template v-else>
                <label class="control">
                    <span class="faint small">Collect queries slower than</span>
                    <span class="select">
                        <select v-model.number="collectThreshold">
                            <option :value="0">every query</option>
                            <option :value="1">1 ms</option>
                            <option :value="10">10 ms</option>
                            <option :value="100">100 ms</option>
                            <option :value="1000">1 s</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                </label>
            </template>
            <label v-if="collecting || collected?.status.collectedFrom" class="control">
                <span class="faint small">Show</span>
                <span class="select">
                    <select v-model.number="hours" @change="loadCollected">
                        <option :value="1">last hour</option>
                        <option :value="6">last 6 hours</option>
                        <option :value="24">last 24 hours</option>
                        <option :value="168">last 7 days</option>
                        <option :value="720">last 30 days</option>
                    </select>
                    <ChevronDown class="icon-sm chevron" />
                </span>
            </label>
            <span class="spacer" />
            <template v-if="collecting">
                <button class="btn ghost" :disabled="busy" @click="collectNow">
                    <RefreshCw class="icon-sm" />Read now
                </button>
                <button class="btn" :disabled="busy" @click="turnOff(false)"><Power class="icon-sm" />Turn off</button>
            </template>
            <template v-else>
                <button
                    v-if="collected?.status.collectedFrom"
                    class="btn ghost"
                    :disabled="busy"
                    @click="turnOff(true)"
                >
                    <Trash2 class="icon-sm" />Delete data
                </button>
                <button class="btn primary" :disabled="busy || ! collected?.status.canEnable" @click="turnOn">
                    <Play class="icon-sm" />Start collecting
                </button>
            </template>
        </div>
        <div v-else class="card controls">
            <label class="file">
                <input type="file" accept=".log,.txt,.gz,.zst,text/plain" @change="openFile">
                <span v-if="busy" class="spinner" />
                <FileText v-else class="icon-sm" />
                <span>{{ fileName ?? 'Choose a slow query log (.log, .gz or .zst)' }}</span>
                <span v-if="file?.format" class="badge">
                    {{ file.format === 'mariadb' ? 'MariaDB' : 'PostgreSQL' }} · {{ count(file.total) }} queries
                </span>
            </label>
        </div>

        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <div v-if="source === 'server' && status?.notice" class="callout info">
            <CircleAlert class="icon" />{{ status.notice }}
        </div>
        <div v-if="source === 'collected' && collected?.status.error" class="callout error">
            <CircleAlert class="icon" />Reading the queries failed: {{ collected.status.error }}
        </div>
        <div v-if="source === 'collected' && collecting && collected?.status.overflow" class="callout warning">
            <CircleAlert class="icon" />The server logged more queries than Strata reads at once (50 000), so some were
            left out of the totals. Collect only slower queries to keep the numbers complete.
        </div>
        <div
            v-if="source === 'collected' && collected && ! collecting && ! collected.status.canEnable"
            class="callout info"
        >
            <CircleAlert class="icon" />The connection is read-only and the server has no performance_schema digests,
            so Strata cannot turn on the slow query log to collect queries.
        </div>

        <template v-if="allGroups.length > 0">
            <div class="summary">
                <span>
                    <strong>{{ count(totalCount) }}</strong> queries in <strong>{{ count(groups.length) }}</strong>
                    shapes · <strong>{{ duration(totalTime) }}</strong> in total
                </span>
                <label v-if="source !== 'collected'" class="switch">
                    <input v-model="onlyThis" type="checkbox">
                    <span class="track" />
                    Only {{ database }}
                </label>
                <span class="spacer" />
                <button class="btn" :disabled="checking || groups.length === 0" @click="checkTop">
                    <span v-if="checking" class="spinner" />
                    <Sparkles v-else class="icon-sm" />
                    Check top {{ Math.min(groups.length, 15) }} with the advisor
                </button>
            </div>

            <div v-if="groups.length === 0" class="card empty-state">
                <span class="empty-icon"><Gauge class="icon" /></span>
                <h3>Nothing for {{ database }}</h3>
                <p>The slow queries belong to other databases; turn off “Only {{ database }}” to see them.</p>
            </div>
            <div v-else class="card list" :class="{ 'with-rows': hasRows }">
                <div class="list-head">
                    <span />
                    <span>Query shape</span>
                    <span class="num calls">Count</span>
                    <span class="num">Total</span>
                    <span class="num wide">Average</span>
                    <span class="num wide">Max</span>
                    <span v-if="hasRows" class="num wide">Rows read</span>
                    <span class="advisor-head">Advisor</span>
                </div>
                <template v-for="group in groups" :key="keyOf(group)">
                    <div class="item" :class="{ open: expanded === keyOf(group) }" @click="toggle(group)">
                        <component
                            :is="expanded === keyOf(group) ? ChevronDown : ChevronRight"
                            class="icon-sm faint"
                        />
                        <div class="sql-cell">
                            <code class="sql">{{ group.pattern }}</code>
                            <span class="faint small">
                                <template v-if="source === 'collected'">
                                    <template v-if="group.lastSeen">last {{ moment(group.lastSeen) }}</template>
                                    <template v-if="keysOf(group)">
                                        · {{ keysOf(group)?.length ? `uses ${keysOf(group)?.join(', ')}` : 'no index' }}
                                    </template>
                                </template>
                                <template v-else>
                                    {{ group.database ?? 'no database' }}
                                    <template v-if="group.lastSeen">
                                        · last {{ group.lastSeen.slice(11, 19) }}
                                    </template>
                                </template>
                                <span class="narrow">
                                    <span class="phone">&nbsp;· {{ count(group.count) }}×</span>
                                    · avg {{ duration(group.averageMs) }} · max {{ duration(group.maxMs) }}
                                </span>
                            </span>
                            <span class="share">
                                <span :style="{ width: `${Math.max(group.totalMs / heaviest * 100, 1)}%` }" />
                            </span>
                        </div>
                        <span class="num calls">{{ count(group.count) }}×</span>
                        <span class="num strong">{{ duration(group.totalMs) }}</span>
                        <span class="num wide">{{ duration(group.averageMs) }}</span>
                        <span class="num wide">{{ duration(group.maxMs) }}</span>
                        <span v-if="hasRows" class="num wide">
                            {{ group.rowsExamined === null ? '—' : count(group.rowsExamined) }}
                        </span>
                        <span class="verdict">
                            <span v-if="checks.get(keyOf(group))?.state === 'running'" class="spinner" />
                            <template v-else-if="findingsOf(group)">
                                <span v-if="findingsOf(group)?.high" class="badge error">
                                    {{ findingsOf(group)?.high }} high
                                </span>
                                <span v-if="findingsOf(group)?.medium" class="badge warning">
                                    {{ findingsOf(group)?.medium }} medium
                                </span>
                                <span v-if="findingsOf(group)?.low" class="badge info">
                                    {{ findingsOf(group)?.low }} low
                                </span>
                                <span v-if="findingsOf(group)?.total === 0" class="badge success">
                                    <CircleCheck class="icon-sm" />fine
                                </span>
                            </template>
                            <span
                                v-else-if="checks.get(keyOf(group))"
                                class="faint small"
                                :title="checks.get(keyOf(group))?.message ?? ''"
                            >
                                {{ checks.get(keyOf(group))?.label }}
                            </span>
                        </span>
                    </div>
                    <div v-if="expanded === keyOf(group)" class="detail">
                        <div class="detail-head">
                            <span class="faint small">Slowest example</span>
                            <span class="spacer" />
                            <button class="btn ghost" @click="openInEditor(group)">
                                <SquareTerminal class="icon-sm" />Open in the editor
                            </button>
                        </div>
                        <pre class="sample">{{ group.sample }}</pre>
                        <div
                            v-if="checks.get(keyOf(group))?.message"
                            class="callout"
                            :class="checks.get(keyOf(group))?.state === 'failed' ? 'error' : 'info'"
                        >
                            <CircleAlert class="icon" />{{ checks.get(keyOf(group))?.message }}
                        </div>
                        <AdvisorPanel
                            v-if="checks.get(keyOf(group))?.report"
                            :report="checks.get(keyOf(group))?.report as AdvisorReport"
                            :sql="group.sample"
                            :root="base(connection, group.database ?? database)"
                            :writable="props.writable && (group.database ?? database) === database"
                            @index-created="(table, name) => indexChanged('Added', table, name)"
                            @index-removed="(table, name) => indexChanged('Removed', table, name)"
                        />
                    </div>
                </template>
            </div>
        </template>
        <div v-else-if="source === 'collected' && collected" class="card empty-state">
            <span class="empty-icon"><History class="icon" /></span>
            <template v-if="collecting">
                <h3>Waiting for queries</h3>
                <p>
                    Strata reads the server every minute. Use the application; queries of {{ database }}
                    ({{ thresholdLabel(collected.status.thresholdMs ?? 0) }}) appear here.
                </p>
            </template>
            <template v-else>
                <h3>Collecting is off for {{ database }}</h3>
                <p>
                    Turn it on to see over hours and days which queries cost the most time, which indexes they use
                    and whether a change helped. It stays on until you turn it off, also after Strata restarts.
                </p>
            </template>
        </div>
        <div
            v-else-if="source === 'server' ? status?.available || status?.recording : file !== null"
            class="card empty-state"
        >
            <span class="empty-icon"><Gauge class="icon" /></span>
            <h3>{{ status?.recording && source === 'server' ? 'Waiting for slow queries' : 'No slow queries' }}</h3>
            <p v-if="source === 'server' && status?.recording">
                Use the application now; its queries ({{ thresholdLabel(status.thresholdMs ?? 0) }}) appear here
                within a few seconds.
            </p>
            <p v-else>Nothing in the log is slower than the threshold.</p>
        </div>

        <template v-if="source === 'collected' && collected">
            <form v-if="collecting" class="card controls" @submit.prevent="addMarker(markLabel.trim())">
                <Flag class="icon-sm faint" />
                <input
                    v-model="markLabel"
                    class="input marker-input"
                    maxlength="200"
                    placeholder="What changed, e.g. new index on orders.status"
                    aria-label="What changed"
                >
                <button class="btn" type="submit" :disabled="marking || markLabel.trim() === ''">Mark a change</button>
            </form>
            <CompareCard
                v-if="collected.markers.length > 0 || collecting"
                :root="base(connection, database)"
                :markers="collected.markers"
            />
            <IndexHealthCard :key="healthKey" :root="base(connection, database)" />
        </template>
    </div>
</template>

<style scoped>
.head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px;
    padding: 16px;
}

.head-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: var(--subtle);
    color: var(--muted);
}

.head-icon.on {
    background: var(--success-soft);
    color: var(--success-text);
}

.head-text {
    flex: 1;
    min-width: 280px;
}

.head-text p {
    margin: 2px 0 0;
}

h3 {
    font-size: 14px;
    font-weight: 650;
}

.small {
    font-size: 12.5px;
}

.controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
}

.control {
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.spacer {
    flex: 1;
}

.marker-input {
    flex: 1;
    min-width: 180px;
}

.file {
    position: relative;
    display: flex;
    flex: 1;
    align-items: center;
    gap: 10px;
    min-height: 48px;
    padding: 10px 14px;
    border: 1.5px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 13px;
    cursor: pointer;
}

.file:hover {
    border-color: var(--accent);
    color: var(--text);
}

.file input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
}

.summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 16px;
    font-size: 13px;
    color: var(--text-2);
}

.list {
    container-type: inline-size;
}

.list-head,
.item {
    display: grid;
    grid-template-columns: 16px minmax(220px, 1fr) 64px 76px 76px 76px 140px;
    align-items: start;
    gap: 12px;
    padding: 10px 14px;
}

.with-rows .list-head,
.with-rows .item {
    grid-template-columns: 16px minmax(220px, 1fr) 64px 76px 76px 76px 84px 140px;
}

.narrow {
    display: none;
}

@container (max-width: 820px) {
    .list-head,
    .item,
    .with-rows .list-head,
    .with-rows .item {
        grid-template-columns: 16px minmax(0, 1fr) 56px 72px 120px;
    }

    .wide {
        display: none;
    }

    .narrow {
        display: inline;
    }
}

.phone {
    display: none;
}

@container (max-width: 520px) {
    .list-head,
    .item,
    .with-rows .list-head,
    .with-rows .item {
        grid-template-columns: 16px minmax(0, 1fr) 68px;
        gap: 10px;
    }

    .calls,
    .advisor-head {
        display: none;
    }

    .phone {
        display: inline;
    }

    .verdict {
        grid-column: 2 / -1;
    }

    .verdict:empty {
        display: none;
    }

    .detail {
        padding-left: 14px;
    }
}

.list-head {
    border-bottom: 1px solid var(--border);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

.item {
    cursor: pointer;
}

.item:hover,
.item.open {
    background: var(--surface-2);
}

.item + .item,
.detail + .item {
    border-top: 1px solid var(--border);
}

.item > .icon-sm {
    margin-top: 2px;
}

.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    color: var(--text-2);
}

.num.strong {
    font-weight: 650;
    color: var(--text);
}

.verdict {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
}

.sql-cell {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.sql {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-2);
    word-break: break-word;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}

.share {
    display: block;
    height: 3px;
    border-radius: 2px;
    background: var(--subtle);
}

.share span {
    display: block;
    height: 100%;
    border-radius: 2px;
    background: var(--accent);
}

.detail {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
    padding: 4px 14px 16px 42px;
    background: var(--surface-2);
}

.detail-head {
    display: flex;
    align-items: center;
}

.sample {
    max-height: 220px;
    margin: 0;
    padding: 10px 12px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    font-family: var(--mono);
    font-size: 12.5px;
    white-space: pre-wrap;
    word-break: break-word;
}

.spinner {
    display: inline-block;
    width: 14px;
    height: 14px;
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
</style>
