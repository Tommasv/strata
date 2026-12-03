<script setup lang="ts">
import { CalendarDays, Clock } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { dateKindOf, fromPicker, pickerTypes, toPicker } from '../dateInput'

const props = defineProps<{
    dataType: string
    value: string | null
    disabled?: boolean
    compact?: boolean
}>()

const emit = defineEmits<{
    pick: [value: string]
}>()

const input = ref<HTMLInputElement | null>(null)
const kind = computed(() => dateKindOf(props.dataType) ?? 'date')
const label = computed(() => kind.value === 'time' ? 'Pick a time' : 'Pick a date')

const open = () => {
    if (input.value === null || props.disabled) {
        return
    }

    input.value.value = toPicker(kind.value, props.value)
    input.value.showPicker()
}

const picked = () => {
    if (input.value === null || input.value.value === '') {
        return
    }

    emit('pick', fromPicker(kind.value, input.value.value))
}
</script>

<template>
    <span class="date-picker" :class="{ compact }">
        <button
            type="button"
            class="picker-button"
            :disabled="disabled"
            :title="label"
            :aria-label="label"
            @mousedown.prevent
            @click="open"
        >
            <Clock v-if="kind === 'time'" class="icon-sm" />
            <CalendarDays v-else class="icon-sm" />
        </button>
        <input
            ref="input"
            class="picker-input"
            :type="pickerTypes[kind]"
            step="1"
            tabindex="-1"
            aria-hidden="true"
            @change="picked"
        >
    </span>
</template>

<style scoped>
.date-picker {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
}

.picker-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: var(--shadow-sm);
    color: var(--muted);
}

.compact .picker-button {
    width: 24px;
    height: 24px;
    border-radius: 5px;
    background: var(--subtle);
    box-shadow: none;
}

.picker-button:hover:not(:disabled) {
    color: var(--text);
}

.picker-button:disabled {
    opacity: 0.5;
}

.picker-input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    pointer-events: none;
}
</style>
