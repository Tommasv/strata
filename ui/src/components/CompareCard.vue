<script setup lang="ts">
import { ArrowDownRight, ArrowUpRight, ChevronDown, CircleAlert, GitCompareArrows } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { get } from '../api'
import { count } from '../format'

type Marker = {
    id: number
    at: string
    label: string
}

type Side = {
    count: number
    averageMs: number
    totalMs: number
}

type Compared = {
    hash: string
    pattern: string
    before: Side | null
    after: Side | null
    change: number | null
}

type Window = {
    from: string
    to: string
}

const props = defineProps<{
    root: string
    markers: Marker[]
}>()

const chosen = ref<number | null>(props.markers[0]?.id ?? null)
const result = ref<{
    before: Window
    after: Window
    groups: Compared[]
} | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const marker = computed(() => props.markers.find((item) => item.id === chosen.value) ?? null)

const duration = (ms: number): string => {
    if (ms >= 1000) {
        return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 2)} s`
    }

    return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`
}

const moment = (value: string): string => new Date(value).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
})

const load = async () => {
    if (marker.value === null) {
        result.value = null

        return
    }

    loading.value = true
    error.value = null

    try {
        result.value = await get(`${props.root}/query-stats/compare?at=${encodeURIComponent(marker.value.at)}`)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        loading.value = false
    }
}

watch(() => props.markers, () => {
    if (! props.markers.some((item) => item.id === chosen.value)) {
        chosen.value = props.markers[0]?.id ?? null
    }
}, {
    deep: true,
})
watch(chosen, load, {
    immediate: true,
})
</script>

<template>
    <div class="card compare">
        <div class="compare-head">
            <span class="head-icon"><GitCompareArrows class="icon" /></span>
            <div class="head-text">
                <h3>Before and after a change</h3>
                <p class="muted small">
                    Average time of each query shape before the change and after it, over equally long windows.
                </p>
            </div>
            <span v-if="markers.length > 0" class="select">
                <select v-model.number="chosen" aria-label="Change to compare around">
                    <option v-for="item in markers" :key="item.id" :value="item.id">
                        {{ moment(item.at) }} · {{ item.label }}
                    </option>
                </select>
                <ChevronDown class="icon-sm chevron" />
            </span>
        </div>
        <p v-if="markers.length === 0" class="muted small">
            Mark a change, such as a new index or a deployment, and Strata compares the queries before and after it.
            Trying an index from the advisor marks it on its own.
        </p>
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <div v-if="loading" class="muted small"><span class="spinner" /> Comparing…</div>
        <template v-else-if="result">
            <p class="muted small">
                Before: {{ moment(result.before.from) }} – {{ moment(result.before.to) }} ·
                After: {{ moment(result.after.from) }} – {{ moment(result.after.to) }}
            </p>
            <p v-if="result.groups.length === 0" class="muted small">No queries were collected in these windows.</p>
            <p v-else-if="result.groups.every((item) => item.after === null)" class="muted small">
                No queries since the change yet; Strata reads the server every minute.
            </p>
            <div v-else class="table">
                <div class="row head-row">
                    <span>Query shape</span>
                    <span class="num">Before</span>
                    <span class="num">After</span>
                    <span class="num">Change</span>
                </div>
                <div v-for="item in result.groups.slice(0, 30)" :key="item.hash" class="row">
                    <code class="sql">{{ item.pattern }}</code>
                    <span class="num">
                        <template v-if="item.before">
                            {{ duration(item.before.averageMs) }}
                            <span class="faint">{{ count(item.before.count) }}×</span>
                        </template>
                        <span v-else class="faint">—</span>
                    </span>
                    <span class="num">
                        <template v-if="item.after">
                            {{ duration(item.after.averageMs) }}
                            <span class="faint">{{ count(item.after.count) }}×</span>
                        </template>
                        <span v-else class="faint">—</span>
                    </span>
                    <span class="num">
                        <span
                            v-if="item.change !== null"
                            class="badge"
                            :class="item.change <= -10 ? 'success' : item.change >= 10 ? 'error' : ''"
                        >
                            <ArrowDownRight v-if="item.change <= -10" class="icon-xs" />
                            <ArrowUpRight v-else-if="item.change >= 10" class="icon-xs" />
                            {{ item.change > 0 ? '+' : '' }}{{ Math.round(item.change) }} %
                        </span>
                        <span v-else class="faint small">
                            {{ ! item.after ? 'gone' : ! item.before ? 'new' : '—' }}
                        </span>
                    </span>
                </div>
            </div>
        </template>
    </div>
</template>

<style scoped>
.compare {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
    container-type: inline-size;
}

.compare-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px;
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

.head-text {
    flex: 1;
    min-width: 220px;
}

.head-text p,
p {
    margin: 0;
}

h3 {
    font-size: 14px;
    font-weight: 650;
}

.small {
    font-size: 12.5px;
}

.select {
    max-width: 100%;
}

.select select {
    max-width: 100%;
}

.row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 110px 110px 90px;
    align-items: start;
    gap: 12px;
    padding: 9px 0;
    border-top: 1px solid var(--border);
}

.head-row {
    border-top: none;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

@container (max-width: 560px) {
    .row {
        grid-template-columns: minmax(0, 1fr) 70px 70px 70px;
        gap: 8px;
    }

    .num .faint {
        display: block;
    }
}

.sql {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-2);
    font-family: var(--mono);
    font-size: 12.5px;
    word-break: break-word;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}

.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    color: var(--text-2);
}

.icon-xs {
    width: 12px;
    height: 12px;
}

.spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid var(--accent-soft);
    border-top-color: var(--accent);
    border-radius: 50%;
    vertical-align: -2px;
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}
</style>
