<script setup lang="ts">
import {
    BaseEdge,
    EdgeLabelRenderer,
    getBezierPath,
    getSmoothStepPath,
    useVueFlow,
    type EdgeProps,
} from '@vue-flow/core'
import { computed } from 'vue'

defineOptions({
    inheritAttrs: false,
})

const props = defineProps<EdgeProps<{
    count: number
    title: string
    flowId: string
    smooth?: boolean
    anchor?: 'source' | 'target' | 'middle'
}> & {
    state: '' | 'active' | 'faded'
}>()

const emit = defineEmits<{
    hover: [id: string | null]
    pick: [id: string]
}>()

const { viewport } = useVueFlow(props.data.flowId)

const path = computed(() => {
    const ends = {
        sourceX: props.sourceX,
        sourceY: props.sourceY,
        sourcePosition: props.sourcePosition,
        targetX: props.targetX,
        targetY: props.targetY,
        targetPosition: props.targetPosition,
    }

    return props.data.smooth === true
        ? getSmoothStepPath({
            ...ends,
            borderRadius: 10,
            offset: 18,
        })
        : getBezierPath(ends)
})

const labelPoint = computed((): [number, number] => {
    const gap = 22

    if (props.data.anchor === 'source') {
        return [props.sourceX + Math.sign(props.targetX - props.sourceX) * gap, props.sourceY]
    }

    if (props.data.anchor === 'target') {
        return [props.targetX + Math.sign(props.sourceX - props.targetX) * gap, props.targetY]
    }

    return [path.value[1], path.value[2]]
})

const labelStyle = computed(() => ({
    transform: `translate(-50%, -50%) translate(${labelPoint.value[0]}px, ${labelPoint.value[1]}px) `
        + `scale(${Math.min(props.data.anchor === undefined ? 4 : 1.6, 1 / viewport.value.zoom)})`,
}))
</script>

<template>
    <BaseEdge :id="id" :path="path[0]" :style="style" :marker-end="markerEnd" />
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
