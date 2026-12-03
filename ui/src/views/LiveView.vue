<script setup lang="ts">
import { Activity, CircleAlert, Pause, Play, Repeat, Sparkles } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { get, post, setDraft, type LiveStatus } from '../api'
import { askConfirmation } from '../confirm'
import { engineLabel } from '../state'

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const status = ref<LiveStatus | null>(null)
const postgres = computed(() => engineLabel(connection) === 'PostgreSQL')
const view = ref<'groups' | 'stream'>('groups')
const onlyThis = ref(true)
const error = ref<string | null>(null)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null
const root = `/api/c/${encodeURIComponent(connection)}`
const remaining = computed(() => {
    if (status.value?.stopsAt === null || status.value?.stopsAt === undefined) {
        return ''
    }

    const seconds = Math.max(0, Math.round((new Date(status.value.stopsAt).getTime() - now.value) / 1000))

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})
const bursts = computed(() => status.value?.groups.filter((group) => group.repeatedInBurst) ?? [])

const refresh = async () => {
    now.value = Date.now()

    try {
        const filter = onlyThis.value ? encodeURIComponent(database) : ''
        status.value = await get<LiveStatus>(`${root}/live?database=${filter}`)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const start = async () => {
    error.value = null

    const answer = await askConfirmation({
        title: 'Start watching queries?',
        message: status.value?.notice ?? '',
        action: 'Start watching',
    })

    if (answer === null) {
        return
    }

    try {
        await post(`${root}/live/start`, {
            minutes: 10,
            confirmed: true,
        })
        await refresh()
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const stop = async () => {
    await post(`${root}/live/stop`)
    await refresh()
}

const advise = async (sql: string, target: string | null) => {
    const name = target ?? database
    setDraft(connection, name, sql)
    await router.push(`/c/${connection}/db/${name}/query`)
}

const time = (value: string) => value.slice(11, 19)

onMounted(async () => {
    await refresh()
    timer = setInterval(refresh, 2000)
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
            <span class="head-icon" :class="{ on: status?.active }"><Activity class="icon" /></span>
            <div class="head-text">
                <h3>{{ status?.active ? 'Watching queries' : 'See what the application asks the database' }}</h3>
                <p class="muted small">{{ status?.description }}</p>
            </div>
            <label class="switch">
                <input v-model="onlyThis" type="checkbox" @change="refresh">
                <span class="track" />
                Only {{ database }}
            </label>
            <span v-if="status?.active" class="badge success">stops in {{ remaining }}</span>
            <button v-if="status?.active" class="btn" @click="stop"><Pause class="icon-sm" />Stop</button>
            <button v-else class="btn primary" @click="start"><Play class="icon-sm" />Start watching</button>
        </div>
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

        <template v-if="status?.active">
            <div v-if="bursts.length > 0" class="callout warning">
                <Repeat class="icon" />
                <span>
                    {{ bursts.length }} query pattern(s) ran 10+ times within a second – check them for N+1 loading
                    (Doctrine: fetch joins or batch loading).
                </span>
            </div>
            <div class="segmented">
                <button :class="{ active: view === 'groups' }" @click="view = 'groups'">
                    Grouped <span class="badge">{{ status.groups.length }}</span>
                    <span v-if="status.exact" class="badge success">exact</span>
                </button>
                <button :class="{ active: view === 'stream' }" @click="view = 'stream'">
                    Stream <span class="badge">{{ status.queries.length }}{{ status.truncated ? '+' : '' }}</span>
                </button>
            </div>

            <div
                v-if="(view === 'groups' ? status.groups.length : status.queries.length) === 0"
                class="card empty-state"
            >
                <span class="empty-icon"><Activity class="icon" /></span>
                <h3>Waiting for queries</h3>
                <p>Open a page of the project in the browser; its queries appear here within a couple of seconds.</p>
            </div>
            <div v-else-if="view === 'groups'" class="card">
                <div v-for="group in status.groups" :key="group.pattern" class="row">
                    <span class="count" :class="{ hot: group.repeatedInBurst }">{{ group.count }}×</span>
                    <div class="sql-cell">
                        <code class="sql">{{ group.pattern }}</code>
                        <span class="faint small">
                            {{ group.database ?? 'no database' }} · last {{ time(group.lastSeen) }}
                            <span v-if="group.repeatedInBurst" class="badge warning">N+1 suspect</span>
                        </span>
                    </div>
                    <button class="btn ghost" title="Open in the advisor" @click="advise(group.sample, group.database)">
                        <Sparkles class="icon-sm" />Advise
                    </button>
                </div>
            </div>
            <div v-else class="card">
                <div v-for="(query, index) in status.queries" :key="index" class="row">
                    <span class="faint small mono time">{{ time(query.time) }}</span>
                    <div class="sql-cell">
                        <code class="sql">{{ query.sql }}</code>
                        <span
                            class="faint small"
                        >
                            {{ query.database ?? 'no database' }} · {{ postgres ? 'process' : 'thread' }}
                            {{ query.thread }}
                        </span>
                    </div>
                    <button
                        class="btn ghost"
                        @click="advise(query.sql, query.database)"
                    >
                        <Sparkles class="icon-sm" />Advise
                    </button>
                </div>
            </div>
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

.segmented {
    align-self: flex-start;
}

.row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 14px;
}

.row + .row {
    border-top: 1px solid var(--border);
}

.count {
    min-width: 48px;
    padding-top: 1px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    color: var(--text-2);
}

.count.hot {
    color: var(--warning-text);
}

.time {
    min-width: 64px;
    padding-top: 2px;
}

.sql-cell {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.sql {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-2);
    word-break: break-word;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
}
</style>
