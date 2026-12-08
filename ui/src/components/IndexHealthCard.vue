<script setup lang="ts">
import { CircleAlert, CircleCheck, Copy, Layers, RefreshCw } from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { get } from '../api'
import { bytes, count } from '../format'

const props = defineProps<{
    root: string
}>()

type Redundant = {
    table: string
    index: string
    columns: string[]
    coveredBy: string
    coveredColumns: string[]
    exact: boolean
    bytes: number | null
    drop: string
}

type Unused = {
    table: string
    index: string
    columns: string[]
    bytes: number | null
    reads: number | null
    foreignKey: string | null
    drop: string | null
}

type Health = {
    redundant: Redundant[]
    unused: Unused[]
    basis: string[]
    since: string | null
}

const health = ref<Health | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const copied = ref<string | null>(null)
const saved = computed(() => [...health.value?.redundant ?? [], ...health.value?.unused ?? []]
    .reduce((total, item) => total + (item.bytes ?? 0), 0))

const load = async () => {
    loading.value = true
    error.value = null

    try {
        health.value = await get<Health>(`${props.root}/query-stats/index-health`)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        loading.value = false
    }
}

const copy = async (text: string) => {
    await navigator.clipboard.writeText(text)
    copied.value = text
    setTimeout(() => {
        copied.value = null
    }, 1500)
}

const since = (value: string): string => new Date(value).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
})

onMounted(load)
</script>

<template>
    <div class="card health">
        <div class="health-head">
            <span class="head-icon"><Layers class="icon" /></span>
            <div class="head-text">
                <h3>Index health</h3>
                <p class="muted small">
                    Indexes that repeat another index or that no query used. Every index slows down writes and takes
                    memory; dropping one is instant.
                </p>
            </div>
            <button class="btn ghost" :disabled="loading" @click="load">
                <span v-if="loading" class="spinner" />
                <RefreshCw v-else class="icon-sm" />Check again
            </button>
        </div>
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <template v-if="health">
            <div
                v-if="health.redundant.length === 0 && health.unused.length === 0"
                class="all-good"
            >
                <CircleCheck class="icon-sm" />
                <span>
                    No duplicate indexes<template v-if="health.basis.length > 0">, and every index was used</template>.
                </span>
            </div>
            <p v-else-if="saved > 0" class="small muted">
                Dropping all of them frees about <strong>{{ bytes(saved) }}</strong>.
            </p>

            <section v-if="health.redundant.length > 0">
                <h4>Duplicate or covered by a longer index</h4>
                <div v-for="item in health.redundant" :key="`${item.table}.${item.index}`" class="row">
                    <div class="row-text">
                        <span class="name">
                            <code>{{ item.table }}.{{ item.index }}</code>
                            <span class="faint small">({{ item.columns.join(', ') }})</span>
                        </span>
                        <span class="small muted">
                            {{ item.exact ? 'Same columns as' : 'Its columns start' }}
                            <code>{{ item.coveredBy }}</code>
                            <template v-if="! item.exact"> ({{ item.coveredColumns.join(', ') }})</template>
                            <template v-if="item.bytes !== null"> · {{ bytes(item.bytes) }}</template>
                        </span>
                    </div>
                    <button class="btn ghost" :title="item.drop" @click="copy(item.drop)">
                        <CircleCheck v-if="copied === item.drop" class="icon-sm" />
                        <Copy v-else class="icon-sm" />{{ copied === item.drop ? 'Copied' : 'Copy DROP' }}
                    </button>
                </div>
            </section>

            <section v-if="health.unused.length > 0">
                <h4>Not used</h4>
                <p class="small muted basis">
                    No query used these indexes according to {{ health.basis.join(' and ') }}.
                    <template v-if="health.since">Collected since {{ since(health.since) }}.</template>
                    Queries that run rarely, such as monthly reports, may still need them.
                </p>
                <div v-for="item in health.unused" :key="`${item.table}.${item.index}`" class="row">
                    <div class="row-text">
                        <span class="name">
                            <code>{{ item.table }}.{{ item.index }}</code>
                            <span class="faint small">({{ item.columns.join(', ') }})</span>
                        </span>
                        <span class="small muted">
                            <template v-if="item.reads !== null">{{ count(item.reads) }} reads</template>
                            <template v-else>not in any collected plan</template>
                            <template v-if="item.bytes !== null"> · {{ bytes(item.bytes) }}</template>
                            <template v-if="item.foreignKey">
                                · needed by the foreign key <code>{{ item.foreignKey }}</code>
                            </template>
                        </span>
                    </div>
                    <button v-if="item.drop" class="btn ghost" :title="item.drop" @click="copy(item.drop)">
                        <CircleCheck v-if="copied === item.drop" class="icon-sm" />
                        <Copy v-else class="icon-sm" />{{ copied === item.drop ? 'Copied' : 'Copy DROP' }}
                    </button>
                </div>
            </section>
            <p v-else-if="health.basis.length === 0" class="small muted basis">
                To find unused indexes, turn on collecting for a while; the server keeps no index statistics.
            </p>
        </template>
    </div>
</template>

<style scoped>
.health {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
}

.health-head {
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

.head-text p {
    margin: 2px 0 0;
}

h3 {
    font-size: 14px;
    font-weight: 650;
}

h4 {
    margin: 4px 0 6px;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

.small {
    font-size: 12.5px;
}

p {
    margin: 0;
}

.basis {
    margin-bottom: 6px;
}

.all-good {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--success-text);
    font-size: 13px;
}

.row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--border);
}

.row-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.name {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    overflow-wrap: anywhere;
}

code {
    font-family: var(--mono);
    font-size: 12.5px;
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
