<script setup lang="ts">
import { BaseEdge, EdgeLabelRenderer, getBezierPath, useVueFlow, type EdgeProps } from '@vue-flow/core'
import { computed } from 'vue'

defineOptions({
    inheritAttrs: false,
})

const props = defineProps<EdgeProps<{
    count: number
    title: string
    flowId: string
}> & {
    state: '' | 'active' | 'faded'
}>()

const emit = defineEmits<{
    hover: [id: string | null]
    pick: [id: string]
}>()

const { viewport } = useVueFlow(props.data.flowId)

const path = computed(() => getBezierPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    sourcePosition: props.sourcePosition,
    targetX: props.targetX,
    targetY: props.targetY,
    targetPosition: props.targetPosition,
}))

const labelStyle = computed(() => ({
    transform: `translate(-50%, -50%) translate(${path.value[1]}px, ${path.value[2]}px) `
        + `scale(${Math.min(4, 1 / viewport.value.zoom)})`,
}))
</script>

<template>
    <BaseEdge :id="id" :path="path[0]" :style="style" />
    <EdgeLabelRenderer>
        <button
            class="group-count nodrag nopan"
            :class="state"
            :style="labelStyle"
            :title="data.title"
            @mouseenter="emit('hover', id)"
            @mouseleave="emit('hover', null)"
            @click.stop="emit('pick', id)"
        >
            {{ data.count }}
        </button>
    </EdgeLabelRenderer>
</template>

<style scoped>
.group-count {
    position: absolute;
    min-width: 24px;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--text-2);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    font-weight: 650;
    line-height: 18px;
    pointer-events: all;
    cursor: pointer;
    transition: opacity 0.12s, border-color 0.12s, color 0.12s;
}

.group-count:hover,
.group-count.active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
}

.group-count.faded {
    opacity: 0.2;
}
</style>
