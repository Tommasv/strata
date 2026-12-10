<script setup lang="ts">
import { CircleAlert, Hourglass, Lock, PlugZap, Search, Square, Unplug } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { get, post, type ServerProcess } from '../api'
import { askConfirmation } from '../confirm'
import { count } from '../format'

const props = defineProps<{
    connection: string
    writable: boolean
}>()

const emit = defineEmits<{
    refreshed: [at: Date]
}>()

const processes = ref<ServerProcess[] | null>(null)
const error = ref<string | null>(null)
const filter = ref('')
const idle = ref(false)
const own = ref(false)
const live = ref(true)
const highlighted = ref<number | null>(null)
const expanded = ref<Set<number>>(new Set())
let timer: ReturnType<typeof setInterval> | null = null

const root = computed(() => `/api/c/${encodeURIComponent(props.connection)}/server/processes`)

const isIdle = (item: ServerProcess): boolean => item.command === 'Sleep' || item.state === 'idle'

const blocking = computed(() => {
    const counts = new Map<number, number>()

    for (const item of processes.value ?? []) {
        for (const id of item.blockedBy) {
            counts.set(id, (counts.get(id) ?? 0) + 1)
        }
    }

    return counts
})

const waiting = computed(() => (processes.value ?? []).filter((item) => item.waiting !== null))

const shown = computed(() => {
    const needle = filter.value.trim().toLowerCase()

    return (processes.value ?? []).filter((item) => (own.value || ! item.own)
        && (idle.value || ! isIdle(item) || item.transactionSeconds !== null || blocking.value.has(item.id))
        && (needle === '' || `${item.id} ${item.user} ${item.host} ${item.database ?? ''} ${item.query ?? ''}`
            .toLowerCase().includes(needle)))
})

const hiddenIdle = computed(() => (processes.value ?? []).filter((item) => (own.value || ! item.own)
    && isIdle(item) && item.transactionSeconds === null && ! blocking.value.has(item.id)).length)

const running = computed(() => (processes.value ?? []).filter((item) => ! item.own && ! isIdle(item)).length)

const duration = (seconds: number): string => {
    if (seconds < 60) {
        return `${seconds} s`
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)} min ${seconds % 60} s`
    }

    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`
}

const stateOf = (item: ServerProcess): {
    label: string
    tone: string
} => {
    if (item.waiting !== null) {
        return {
            label: `Waiting for a ${item.waiting}`,
            tone: 'error',
        }
    }

    if (isIdle(item)) {
        return item.transactionSeconds === null
            ? {
                label: 'Idle',
                tone: '',
            }
            : {
                label: 'Idle in transaction',
                tone: 'warning',
            }
    }

    return {
        label: item.state === null || item.state === 'active' ? item.command : item.state,
        tone: 'info',
    }
}

const shortQuery = (query: string): string => query.length > 80 ? `${query.slice(0, 80)}…` : query

const load = async () => {
    try {
        processes.value = await get<ServerProcess[]>(root.value)
        error.value = null
        emit('refreshed', new Date())
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const kill = async (item: ServerProcess, connection: boolean) => {
    const answer = await askConfirmation({
        title: connection ? `Close connection ${item.id}?` : `Stop the query of ${item.id}?`,
        message: connection
            ? `The connection of ${item.user}@${item.host} is closed and its open transaction is rolled back. `
                + 'The application sees a lost connection.'
            : 'The running statement is cancelled and its changes are rolled back. The connection stays open.',
        action: connection ? 'Close connection' : 'Stop query',
        code: item.query ?? '',
    })

    if (answer === null) {
        return
    }

    try {
        await post(`${root.value}/${item.id}/kill`, {
            connection,
            confirmed: true,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    }

    await load()
}

const jump = (id: number) => {
    highlighted.value = id
    idle.value = idle.value || (processes.value ?? []).some((item) => item.id === id && isIdle(item))
    document.getElementById(`process-${id}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
    })
}

const toggle = (id: number) => {
    const next = new Set(expanded.value)

    if (! next.delete(id)) {
        next.add(id)
    }

    expanded.value = next
}

const schedule = () => {
    if (timer !== null) {
        clearInterval(timer)
        timer = null
    }

    if (live.value) {
        timer = setInterval(() => {
            if (document.visibilityState === 'visible') {
                void load()
            }
        }, 3000)
    }
}

watch(live, schedule)

watch(() => props.connection, () => {
    processes.value = null
    void load()
})

onMounted(async () => {
    await load()
    schedule()
})

onBeforeUnmount(() => {
    if (timer !== null) {
        clearInterval(timer)
    }
})

defineExpose({
    load,
})
</script>

<template>
    <div class="processes">
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

        <div v-for="item in waiting" :key="item.id" class="callout warning wait">
            <Hourglass class="icon" />
            <div>
                <strong>{{ item.id }}</strong> has waited {{ duration(item.seconds) }} for a {{ item.waiting }}
                <template v-if="item.query">
                    on <code class="inline-code">{{ shortQuery(item.query) }}</code>
                </template>.
                <template v-if="item.blockedBy.length > 0">
                    {{ item.blockersGuessed ? 'Most likely held by a transaction left open by' : 'Held by' }}
                    <template v-for="(id, index) in item.blockedBy" :key="id">
                        <button class="link" @click="jump(id)">{{ id }}</button>{{ index < item.blockedBy.length - 1
                            ? ', ' : '' }}
                    </template>.
                    <template v-if="item.blockersGuessed">
                        MariaDB names the holder only with the METADATA_LOCK_INFO plugin, so these are the
                        connections that were already open when the wait began, the oldest first.
                    </template>
                </template>
            </div>
        </div>

        <div class="card bar">
            <label class="search-field">
                <Search class="icon-sm icon" />
                <input v-model="filter" class="input" placeholder="User, database or query">
            </label>
            <label class="switch">
                <input v-model="idle" type="checkbox"><span class="track" />Idle connections
                <span v-if="hiddenIdle > 0 && ! idle" class="faint">{{ count(hiddenIdle) }}</span>
            </label>
            <label class="switch">
                <input v-model="own" type="checkbox"><span class="track" />Strata's own
            </label>
            <span class="spacer" />
            <span class="faint small summary">
                {{ count(running) }} running · {{ count(waiting.length) }} waiting
            </span>
            <label class="switch">
                <input v-model="live" type="checkbox"><span class="track" />Refresh every 3 s
            </label>
        </div>

        <div v-if="processes === null && ! error" class="card card-body skeletons">
            <div v-for="index in 5" :key="index" class="skeleton line" />
        </div>
        <div v-else-if="shown.length === 0 && processes !== null" class="card empty-state">
            <span class="empty-icon"><PlugZap class="icon" /></span>
            <h3>Nothing running</h3>
            <p v-if="filter.trim() !== ''">No connection matches the filter.</p>
            <p v-else>No query is running and no connection holds a transaction open.</p>
            <button v-if="! idle && hiddenIdle > 0" class="btn" @click="idle = true">
                Show {{ count(hiddenIdle) }} idle connections
            </button>
        </div>
        <ul v-else class="list">
            <li
                v-for="item in shown"
                :id="`process-${item.id}`"
                :key="item.id"
                class="card process"
                :class="{ highlighted: highlighted === item.id, blocker: blocking.has(item.id) }"
            >
                <div class="head">
                    <span class="mono pid">{{ item.id }}</span>
                    <span class="who">
                        <strong>{{ item.user || 'unknown' }}</strong>
                        <span class="faint">@{{ item.host }}</span>
                    </span>
                    <span v-if="item.database" class="badge">{{ item.database }}</span>
                    <span class="badge" :class="stateOf(item).tone">{{ stateOf(item).label }}</span>
                    <span v-if="blocking.has(item.id)" class="badge error">
                        <Lock class="icon-xs" />Blocks {{ blocking.get(item.id) }}
                    </span>
                    <span v-if="item.own" class="badge accent">Strata</span>
                    <span class="spacer" />
                    <span class="faint small times">
                        {{ duration(item.seconds) }}
                        <template v-if="item.transactionSeconds !== null">
                            · transaction {{ duration(item.transactionSeconds) }}
                        </template>
                    </span>
                    <span v-if="props.writable && ! item.own" class="actions">
                        <button
                            v-if="! isIdle(item)"
                            class="btn ghost small danger"
                            title="Cancel the running statement, keep the connection"
                            @click="kill(item, false)"
                        >
                            <Square class="icon-sm" />Stop query
                        </button>
                        <button
                            class="btn ghost small danger"
                            title="Close the connection and roll back its transaction"
                            @click="kill(item, true)"
                        >
                            <Unplug class="icon-sm" />Close
                        </button>
                    </span>
                </div>
                <button
                    v-if="item.query"
                    class="query mono"
                    :class="{ open: expanded.has(item.id) }"
                    :title="expanded.has(item.id) ? 'Collapse' : 'Show the whole statement'"
                    @click="toggle(item.id)"
                >
                    {{ item.query }}
                </button>
                <p v-if="item.blockedBy.length > 0" class="small blocked">
                    {{ item.blockersGuessed ? 'Probably waits for' : 'Waits for' }}
                    <template v-for="(id, index) in item.blockedBy" :key="id">
                        <button class="link" @click="jump(id)">{{ id }}</button>{{ index < item.blockedBy.length - 1
                            ? ', ' : '' }}
                    </template>
                </p>
            </li>
        </ul>
    </div>
</template>

<style scoped>
.processes {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    padding: 10px 12px;
}

.bar .search-field {
    flex: 1 1 220px;
    max-width: 360px;
}

.summary {
    white-space: nowrap;
}

.wait code {
    word-break: break-all;
}

.list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.process {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 14px;
    transition: box-shadow 0.2s, border-color 0.2s;
}

.process.blocker {
    border-color: var(--error);
}

.process.highlighted {
    box-shadow: 0 0 0 3px var(--accent-soft);
    border-color: var(--accent);
}

.head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-width: 0;
}

.pid {
    min-width: 3ch;
    color: var(--muted);
    font-size: 12px;
}

.who {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.badge .icon-xs {
    width: 12px;
    height: 12px;
    margin-right: 3px;
}

.times {
    white-space: nowrap;
}

.actions {
    display: flex;
    gap: 4px;
}

.btn.small {
    height: 28px;
    padding: 0 8px;
    font-size: 12px;
}

.query {
    display: -webkit-box;
    width: 100%;
    padding: 8px 10px;
    overflow: hidden;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--text);
    font-size: 12px;
    line-height: 1.5;
    text-align: left;
    white-space: pre-wrap;
    word-break: break-word;
    cursor: pointer;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}

.query.open {
    display: block;
}

.blocked {
    margin: 0;
    color: var(--error-text);
}

.link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-family: var(--mono, monospace);
    text-decoration: underline;
    cursor: pointer;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.skeleton.line {
    height: 14px;
}

.small {
    font-size: 12px;
}

@media (width <= 560px) {
    .bar .search-field {
        max-width: none;
    }

    .times {
        width: 100%;
    }
}
</style>
