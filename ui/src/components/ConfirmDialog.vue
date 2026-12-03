<script setup lang="ts">
import { TriangleAlert } from 'lucide-vue-next'
import { computed, nextTick, ref, watch } from 'vue'
import { confirmation } from '../confirm'

const typed = ref('')
const input = ref<HTMLInputElement | null>(null)
const confirmButton = ref<HTMLButtonElement | null>(null)

watch(() => confirmation.pending, async (pending) => {
    typed.value = ''

    if (pending === null) {
        return
    }

    await nextTick()

    if (pending.expected === null) {
        confirmButton.value?.focus()
    } else {
        input.value?.focus()
    }
})

const accept = () => {
    const pending = confirmation.pending

    if (pending === null || (pending.expected !== null && typed.value !== pending.expected)) {
        return
    }

    pending.resolve(pending.expected ?? 'yes')
}

const canConfirm = computed(() => confirmation.pending?.expected === null
    || typed.value === confirmation.pending?.expected)

const cancel = () => confirmation.pending?.resolve(null)
</script>

<template>
    <Transition name="fade">
        <div v-if="confirmation.pending" class="overlay" @click.self="cancel" @keydown.esc="cancel">
            <form class="dialog" @submit.prevent="accept">
                <div class="dialog-icon"><TriangleAlert class="icon" /></div>
                <div class="dialog-body">
                    <h3>{{ confirmation.pending.title }}</h3>
                    <p class="message">{{ confirmation.pending.message }}</p>
                    <pre v-if="confirmation.pending.code" class="code-block mono">{{ confirmation.pending.code }}</pre>
                    <label v-if="confirmation.pending.expected !== null" class="typed">
                        <span>
                            Type <code class="inline-code">{{ confirmation.pending.expected }}</code> to continue
                        </span>
                        <input
                            ref="input"
                            v-model="typed"
                            class="input mono"
                            autocomplete="off"
                            spellcheck="false"
                            @keydown.esc="cancel"
                        >
                    </label>
                    <div class="actions">
                        <button type="button" class="btn" @click="cancel">Cancel</button>
                        <button
                            ref="confirmButton"
                            type="submit"
                            class="btn primary"
                            :class="{ destructive: confirmation.pending.expected !== null }"
                            :disabled="! canConfirm"
                        >
                            {{ confirmation.pending.action }}
                        </button>
                    </div>
                </div>
            </form>
        </div>
    </Transition>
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
    gap: 14px;
    width: min(540px, 100%);
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.dialog-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--warning-soft);
    color: var(--warning-text);
    flex-shrink: 0;
}

.dialog-body {
    flex: 1;
    min-width: 0;
}

h3 {
    font-size: 15px;
    font-weight: 650;
}

.message {
    margin: 6px 0 12px;
    color: var(--text-2);
    white-space: pre-wrap;
}

.code-block {
    margin-bottom: 12px;
    max-height: 220px;
    overflow: auto;
}

.typed {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 13px;
    color: var(--text-2);
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
}

.btn.primary.destructive {
    background: var(--error);
    border-color: var(--error);
}

.fade-enter-active,
.fade-leave-active {
    transition: opacity 0.12s;
}

.fade-enter-from,
.fade-leave-to {
    opacity: 0;
}
</style>
