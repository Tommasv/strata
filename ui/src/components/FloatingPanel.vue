<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

export type Anchor = {
    left: number
    top: number
    right: number
    bottom: number
}

const props = defineProps<{
    anchor: Anchor
    label: string
    width?: number
}>()

const emit = defineEmits<{
    close: []
}>()

const panel = ref<HTMLElement | null>(null)
const position = ref({
    left: 0,
    top: 0,
})
const sheet = ref(false)

const place = async () => {
    sheet.value = window.innerWidth < 600
    await nextTick()
    const element = panel.value

    if (element === null || sheet.value) {
        return
    }

    const width = element.offsetWidth
    const height = element.offsetHeight
    const below = props.anchor.bottom + 6
    const above = props.anchor.top - 6 - height
    let top = below

    if (below + height > window.innerHeight - 8) {
        top = above >= 8 ? above : Math.max(8, window.innerHeight - 8 - height)
    }

    position.value = {
        left: Math.min(Math.max(8, props.anchor.left), window.innerWidth - width - 8),
        top,
    }
}

const focusFirst = async () => {
    await nextTick()

    if (sheet.value) {
        return
    }

    panel.value?.querySelector<HTMLElement>('[data-autofocus], input:not([type=checkbox]), button')?.focus({
        preventScroll: true,
    })
}

const onDocumentDown = (event: MouseEvent) => {
    const target = event.target as HTMLElement

    if (panel.value?.contains(target) !== true && target.closest('[data-filter-trigger]') === null) {
        emit('close')
    }
}

const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
        event.stopPropagation()
        emit('close')
    }
}

const onResize = () => emit('close')

watch(() => props.anchor, async () => {
    await place()
    await focusFirst()
})

onMounted(async () => {
    document.addEventListener('pointerdown', onDocumentDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    await place()
    await focusFirst()
})

onBeforeUnmount(() => {
    document.removeEventListener('pointerdown', onDocumentDown)
    document.removeEventListener('keydown', onKey)
    window.removeEventListener('resize', onResize)
})

defineExpose({
    place,
})
</script>

<template>
    <Teleport to="body">
        <div v-if="sheet" class="floating-backdrop" @pointerdown="emit('close')" />
        <div
            ref="panel"
            class="floating card"
            :class="{ sheet }"
            role="dialog"
            :aria-label="props.label"
            :style="sheet ? undefined : {
                left: `${position.left}px`,
                top: `${position.top}px`,
                width: props.width === undefined ? undefined : `${props.width}px`,
            }"
        >
            <slot />
        </div>
    </Teleport>
</template>

<style scoped>
.floating {
    position: fixed;
    z-index: 60;
    display: flex;
    flex-direction: column;
    width: 300px;
    max-width: calc(100vw - 16px);
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    box-shadow: var(--shadow-lg);
    font-size: 13px;
    animation: floating-in 0.12s ease-out;
}

.floating.sheet {
    right: 0;
    bottom: 0;
    left: 0;
    width: auto;
    max-width: none;
    max-height: 82vh;
    border-radius: 14px 14px 0 0;
    padding-bottom: max(8px, env(safe-area-inset-bottom));
}

.floating-backdrop {
    position: fixed;
    inset: 0;
    z-index: 59;
    background: rgb(0 0 0 / 0.25);
}

@keyframes floating-in {
    from {
        opacity: 0;
        transform: translateY(-3px);
    }
}

.floating.sheet :deep(.option),
.floating.sheet :deep(button) {
    min-height: 40px;
}

@media (prefers-reduced-motion: reduce) {
    .floating {
        animation: none;
    }
}
</style>
