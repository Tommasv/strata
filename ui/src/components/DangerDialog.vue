<script setup lang="ts">
import { CircleAlert, PenLine, Trash2, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'

const props = defineProps<{
    title: string
    message: string
    code: string | null
    expected: string | null
    action: string
    busy: boolean
    error: string | null
    kind?: 'delete' | 'change'
}>()

const emit = defineEmits<{
    confirm: [typed: string]
    close: []
}>()

const typed = ref('')
const input = ref<HTMLInputElement | null>(null)
const canConfirm = computed(() => ! props.busy && props.code !== null
    && (props.expected === null || typed.value === props.expected))

const submit = () => {
    if (canConfirm.value) {
        emit('confirm', typed.value)
    }
}

const close = () => {
    if (! props.busy) {
        emit('close')
    }
}

onMounted(async () => {
    await nextTick()
    input.value?.focus()
})
</script>

<template>
    <div class="overlay" @click.self="close">
        <form class="dialog" @submit.prevent="submit" @keydown.esc="close">
            <div class="dialog-head">
                <span class="dialog-icon" :class="kind ?? 'delete'">
                    <PenLine v-if="kind === 'change'" class="icon" />
                    <Trash2 v-else class="icon" />
                </span>
                <div>
                    <h3>{{ title }}</h3>
                    <p class="muted small">{{ message }}</p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" :disabled="busy" @click="close">
                    <X class="icon-sm" />
                </button>
            </div>

            <slot />

            <div class="field">
                <span class="label">SQL that will run</span>
                <div v-if="code === null" class="skeleton" />
                <pre v-else class="code-block mono sql">{{ code }}</pre>
            </div>

            <label v-if="expected !== null" class="field">
                <span class="label">Type <code class="inline-code">{{ expected }}</code> to confirm</span>
                <input
                    ref="input"
                    v-model="typed"
                    class="input mono"
                    autocomplete="off"
                    spellcheck="false"
                    :disabled="busy"
                >
            </label>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="actions">
                <button type="button" class="btn" :disabled="busy" @click="close">Cancel</button>
                <button
                    type="submit"
                    class="btn"
                    :class="kind === 'change' ? 'primary' : 'danger solid'"
                    :disabled="! canConfirm"
                >
                    <PenLine v-if="kind === 'change'" class="icon-sm" />
                    <Trash2 v-else class="icon-sm" />{{ busy ? 'Working…' : action }}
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
    width: min(580px, 100%);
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

.dialog-icon.change {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.dialog-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--error-soft);
    color: var(--error);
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

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.sql {
    max-height: 180px;
    margin: 0;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

.btn.danger.solid {
    border-color: var(--error);
    background: var(--error);
    color: #fff;
}

.btn.danger.solid:hover:not(:disabled) {
    border-color: var(--error-text);
    background: var(--error-text);
    color: #fff;
}

.btn.danger.solid:disabled {
    opacity: 0.5;
}
</style>
