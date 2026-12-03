<script setup lang="ts">
import { CircleAlert, Dices, RefreshCw, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { post } from '../api'

type Sample = {
    columns: string[]
    plan: Array<{
        column: string
        generator: string
    }>
    skipped: Array<{
        column: string
        reason: string
    }>
    rows: unknown[][]
    ignoreDuplicates: boolean
}

const props = defineProps<{
    root: string
    table: string
}>()

const emit = defineEmits<{
    done: [inserted: number, requested: number]
    close: []
}>()

const maxRows = 10000
const count = ref(100)
const sample = ref<Sample | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const input = ref<HTMLInputElement | null>(null)
const valid = computed(() => Number.isInteger(count.value) && count.value >= 1 && count.value <= maxRows)
const canConfirm = computed(() => valid.value && sample.value !== null && ! busy.value)

const shown = (value: unknown): string => {
    if (value === null) {
        return 'NULL'
    }

    return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

const loadSample = async () => {
    loading.value = true
    error.value = null

    try {
        sample.value = await post<Sample>(`${props.root}/generate`, {
            count: 5,
            preview: true,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        loading.value = false
    }
}

const submit = async () => {
    if (! canConfirm.value) {
        return
    }

    busy.value = true
    error.value = null

    try {
        const result = await post<{
            inserted: number
            requested: number
        }>(`${props.root}/generate`, {
            count: count.value,
            confirmed: true,
        })
        emit('done', result.inserted, result.requested)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const close = () => {
    if (! busy.value) {
        emit('close')
    }
}

onMounted(async () => {
    await nextTick()
    input.value?.select()
    await loadSample()
})
</script>

<template>
    <div class="overlay" @click.self="close">
        <form class="dialog" @submit.prevent="submit" @keydown.esc="close">
            <div class="dialog-head">
                <span class="dialog-icon"><Dices class="icon" /></span>
                <div>
                    <h3>Generate test rows in {{ table }}</h3>
                    <p class="muted small">
                        Values are made up from column names and types; foreign keys point to existing rows.
                        Everything is inserted in one transaction.
                    </p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" :disabled="busy" @click="close">
                    <X class="icon-sm" />
                </button>
            </div>

            <label class="field count">
                <span class="label">Number of rows</span>
                <input
                    ref="input"
                    v-model.number="count"
                    class="input mono"
                    type="number"
                    min="1"
                    :max="maxRows"
                    :disabled="busy"
                >
                <span class="muted small">At most {{ maxRows.toLocaleString('en') }} at once.</span>
            </label>

            <div class="field">
                <div class="label-row">
                    <span class="label">Sample</span>
                    <button
                        type="button"
                        class="btn ghost small-btn"
                        :disabled="loading || busy"
                        @click="loadSample"
                    >
                        <RefreshCw class="icon-sm" :class="{ spin: loading }" />New sample
                    </button>
                </div>
                <div v-if="sample === null" class="skeleton" />
                <div v-else class="sample">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th v-for="column in sample.columns" :key="column">
                                    <span class="mono">{{ column }}</span>
                                    <span class="generator">
                                        {{ sample.plan.find((item) => item.column === column)?.generator }}
                                    </span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(row, index) in sample.rows" :key="index">
                                <td
                                    v-for="(value, position) in row"
                                    :key="position"
                                    class="mono"
                                    :class="{ faint: value === null }"
                                >
                                    {{ shown(value) }}
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div v-if="sample && (sample.skipped.length > 0 || sample.ignoreDuplicates)" class="notes small muted">
                <span v-for="item in sample.skipped" :key="item.column">
                    <code class="inline-code">{{ item.column }}</code> {{ item.reason }}
                </span>
                <span v-if="sample.ignoreDuplicates">
                    Rows that would duplicate a composite key are skipped, so fewer rows may be inserted.
                </span>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="actions">
                <button type="button" class="btn" :disabled="busy" @click="close">Cancel</button>
                <button type="submit" class="btn primary" :disabled="! canConfirm">
                    <Dices class="icon-sm" />{{ busy ? 'Inserting…' : `Insert ${valid ? count : ''} rows` }}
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
    width: min(760px, 100%);
    max-height: calc(100vh - 48px);
    overflow-y: auto;
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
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

.field.count .input {
    width: 160px;
}

.label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.small-btn {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
}

.spin {
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.sample {
    overflow: auto;
    max-height: 260px;
    border: 1px solid var(--border);
    border-radius: 10px;
}

.sample th {
    vertical-align: bottom;
}

.sample th .mono {
    display: block;
}

.generator {
    display: block;
    margin-top: 2px;
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
    white-space: nowrap;
}

.sample td {
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
}

.skeleton {
    height: 160px;
}

.notes {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}
</style>
