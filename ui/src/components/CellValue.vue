<script setup lang="ts">
import { Braces, Check, Copy } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { CellValue } from '../api'
import { bytes } from '../format'

const props = defineProps<{
    value: CellValue
}>()

const expanded = ref(false)
const pretty = ref(true)
const copied = ref(false)
const limit = 300
const text = computed(() => typeof props.value === 'string' ? props.value : null)
const json = computed(() => {
    const value = text.value

    if (value === null || ! /^\s*[[{]/.test(value)) {
        return null
    }

    try {
        return JSON.stringify(JSON.parse(value), null, 2)
    } catch {
        return null
    }
})

const copy = async () => {
    await navigator.clipboard.writeText(text.value ?? String(props.value))
    copied.value = true
    setTimeout(() => {
        copied.value = false
    }, 1200)
}
</script>

<template>
    <span v-if="value === null" class="cell-null">NULL</span>
    <span v-else-if="typeof value === 'object'" class="cell-binary">
        0x{{ value.hex }}{{ value.length > value.hex.length / 2 ? '…' : '' }}
        <span class="faint">binary · {{ bytes(value.length) }}</span>
    </span>
    <div v-else-if="json !== null" class="json">
        <div class="tools">
            <span class="badge info"><Braces class="icon-sm" />JSON</span>
            <button type="button" class="link" @click="pretty = ! pretty">{{ pretty ? 'Raw' : 'Formatted' }}</button>
            <button type="button" class="link" @click="copy">
                <Check v-if="copied" class="icon-sm" /><Copy v-else class="icon-sm" />
            </button>
        </div>
        <pre class="code-block">{{ pretty ? json : text }}</pre>
    </div>
    <span v-else-if="text !== null && text.length > limit" class="long">
        {{ expanded ? text : `${text.slice(0, limit)}…` }}
        <button type="button" class="link" @click="expanded = ! expanded">
            {{ expanded ? 'Show less' : `Show all (${text.length.toLocaleString('en')} characters)` }}
        </button>
    </span>
    <span v-else>{{ value }}</span>
</template>

<style scoped>
.json {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.tools {
    display: flex;
    align-items: center;
    gap: 8px;
}

.link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: none;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-family: var(--font);
    font-size: 12px;
}

.code-block {
    max-height: 260px;
    overflow: auto;
    font-size: 12px;
}

.long {
    white-space: pre-wrap;
}
</style>
