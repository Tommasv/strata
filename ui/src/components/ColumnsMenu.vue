<script setup lang="ts">
import { ArrowDown, ArrowUp, Columns3, RotateCcw } from 'lucide-vue-next'
import { onBeforeUnmount, onMounted, ref } from 'vue'

const props = defineProps<{
    columns: string[]
    hidden: string[]
    customized: boolean
}>()

const emit = defineEmits<{
    toggle: [column: string]
    move: [column: string, delta: number]
    reset: []
}>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)

const onDocumentClick = (event: MouseEvent) => {
    if (open.value && root.value !== null && ! root.value.contains(event.target as HTMLElement)) {
        open.value = false
    }
}

onMounted(() => {
    document.addEventListener('mousedown', onDocumentClick)
})

onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onDocumentClick)
})
</script>

<template>
    <div ref="root" class="columns-menu">
        <button
            type="button"
            class="btn"
            :class="{ active: open }"
            title="Show, hide and reorder columns"
            @click="open = ! open"
        >
            <Columns3 class="icon-sm" />Columns
            <span v-if="props.hidden.length > 0" class="badge accent">{{ props.hidden.length }} hidden</span>
        </button>
        <div v-if="open" class="panel card" @keydown.esc="open = false">
            <div class="panel-head">
                <span class="muted small">Shown in this order, remembered for this table</span>
                <button
                    type="button"
                    class="btn ghost small"
                    :disabled="! props.customized"
                    @click="emit('reset')"
                >
                    <RotateCcw class="icon-sm" />Reset
                </button>
            </div>
            <div class="list">
                <div v-for="(column, index) in props.columns" :key="column" class="item">
                    <label class="check">
                        <input
                            type="checkbox"
                            :checked="! props.hidden.includes(column)"
                            @change="emit('toggle', column)"
                        >
                        <span class="mono" :class="{ faint: props.hidden.includes(column) }">{{ column }}</span>
                    </label>
                    <button
                        type="button"
                        class="btn ghost icon-only small"
                        title="Move up"
                        :disabled="index === 0"
                        @click="emit('move', column, -1)"
                    >
                        <ArrowUp class="icon-sm" />
                    </button>
                    <button
                        type="button"
                        class="btn ghost icon-only small"
                        title="Move down"
                        :disabled="index === props.columns.length - 1"
                        @click="emit('move', column, 1)"
                    >
                        <ArrowDown class="icon-sm" />
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.columns-menu {
    position: relative;
}

.btn.active {
    border-color: var(--accent);
    color: var(--accent-text);
}

.panel {
    position: absolute;
    right: 0;
    top: 38px;
    z-index: 30;
    display: flex;
    flex-direction: column;
    width: 300px;
    max-height: min(460px, calc(100vh - 220px));
    padding: 6px;
    box-shadow: var(--shadow-lg);
}

.panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 4px 8px 8px;
    border-bottom: 1px solid var(--border);
}

.list {
    overflow-y: auto;
    padding-top: 4px;
}

.item {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 2px 0 6px;
    border-radius: 6px;
}

.item:hover {
    background: var(--hover);
}

.check {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    gap: 8px;
    height: 30px;
    font-size: 12.5px;
    cursor: pointer;
}

.check span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.btn.small {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
}

.btn.icon-only.small {
    width: 26px;
    padding: 0;
}

.item .btn {
    opacity: 0;
}

.item:hover .btn,
.item .btn:focus-visible {
    opacity: 1;
}

.item .btn:disabled {
    opacity: 0;
}
</style>
