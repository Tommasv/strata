<script setup lang="ts">
import { Minus, Pencil, Plus, X } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { RowDiff } from '../api'
import { cell } from '../format'

const props = defineProps<{
    diff: RowDiff
    before: string
    after: string
}>()

const emit = defineEmits<{
    close: []
}>()

const tab = ref<'changed' | 'added' | 'removed'>(props.diff.counts.changed > 0 ? 'changed'
    : props.diff.counts.added > 0 ? 'added' : 'removed')
const shown = computed(() => props.diff.columns.slice(0, 8))
const keyText = (row: Record<string, unknown>) => props.diff.primaryKey.map((column) => String(row[column])).join(', ')
</script>

<template>
    <div class="card row-diff">
        <div class="card-head">
            <h3>Rows of <span class="mono">{{ diff.table }}</span>: {{ before }} → {{ after }}</h3>
            <span class="spacer" />
            <button class="btn ghost icon-only" title="Close" @click="emit('close')"><X class="icon-sm" /></button>
        </div>
        <div class="card-body body">
            <div class="segmented">
                <button :class="{ active: tab === 'changed' }" @click="tab = 'changed'">
                    <Pencil class="icon-sm" />Changed <span class="badge warning">{{ diff.counts.changed }}</span>
                </button>
                <button :class="{ active: tab === 'added' }" @click="tab = 'added'">
                    <Plus class="icon-sm" />Added <span class="badge success">{{ diff.counts.added }}</span>
                </button>
                <button :class="{ active: tab === 'removed' }" @click="tab = 'removed'">
                    <Minus class="icon-sm" />Removed <span class="badge error">{{ diff.counts.removed }}</span>
                </button>
            </div>

            <div v-if="tab === 'changed'" class="changes">
                <p v-if="diff.changed.length === 0" class="muted small">No row was changed.</p>
                <div v-for="(row, index) in diff.changed" :key="index" class="changed-row">
                    <span class="faint small mono">{{ diff.primaryKey.join(', ') }} = {{ keyText(row.key) }}</span>
                    <div v-for="column in row.columns" :key="column" class="value-change">
                        <span class="mono column">{{ column }}</span>
                        <code class="old">{{ cell(row.saved[column]) }}</code>
                        <span class="faint">→</span>
                        <code class="new">{{ cell(row.current[column]) }}</code>
                    </div>
                </div>
            </div>
            <div v-else class="table-scroll">
                <table class="data-table cells">
                    <thead>
                        <tr><th v-for="column in shown" :key="column">{{ column }}</th></tr>
                    </thead>
                    <tbody>
                        <tr v-for="(row, index) in tab === 'added' ? diff.added : diff.removed" :key="index">
                            <td v-for="column in shown" :key="column" :class="{ 'cell-null': row[column] === null }">
                                {{ cell(row[column]) }}
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>
            <p v-if="diff.counts[tab] > diff.limit" class="faint small">Showing the first {{ diff.limit }} rows.</p>
        </div>
    </div>
</template>

<style scoped>
h3 {
    font-size: 13.5px;
    font-weight: 600;
}

.body {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.segmented {
    align-self: flex-start;
}

.small {
    font-size: 12.5px;
}

.changes {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-height: 420px;
    overflow: auto;
}

.changed-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}

.value-change {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.column {
    min-width: 120px;
    font-weight: 600;
}

.old {
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--error-soft);
    color: var(--error-text);
    text-decoration: line-through;
}

.new {
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--success-soft);
    color: var(--success-text);
}
</style>
