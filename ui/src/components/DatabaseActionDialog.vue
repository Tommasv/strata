<script setup lang="ts">
import { CircleAlert, Copy, PenLine, ShieldCheck, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { base, get, post, waitForOperation, type Operation } from '../api'
import { loadDatabases } from '../state'

const props = defineProps<{
    connection: string
    database: string
    mode: 'duplicate' | 'rename' | 'anonymize'
}>()

const emit = defineEmits<{
    close: []
}>()

type RuleRow = {
    table: string
    column: string
    columnType: string
    rule: string
    enabled: boolean
}

type AnonymizeInfo = {
    rules: string[]
    detected: Array<{
        table: string
        column: string
        rule: string
        columnType: string
    }>
    columns: Array<{
        table: string
        column: string
        columnType: string
    }>
}

const ruleLabels: Record<string, string> = {
    email: 'E-mail',
    phone: 'Phone',
    firstName: 'First name',
    lastName: 'Last name',
    fullName: 'Full name',
    street: 'Street',
    city: 'City',
    zip: 'Postcode',
    ip: 'IP address',
    birthDate: 'Birth date',
    password: 'Password hash',
    iban: 'Bank account',
    clear: 'Empty text',
}

const router = useRouter()
const suffix = props.mode === 'anonymize' ? '_anon' : props.mode === 'duplicate' ? '_copy' : '_new'
const target = ref(`${props.database}${suffix}`)
const confirmText = ref('')
const error = ref<string | null>(null)
const running = ref<Operation | null>(null)
const busy = ref(false)
const info = ref<AnonymizeInfo | null>(null)
const rows = ref<RuleRow[]>([])
const extraColumn = ref('')
const input = ref<HTMLInputElement | null>(null)
const validName = computed(() => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(target.value)
    && target.value !== props.database)
const titles = {
    duplicate: 'Duplicate database',
    rename: 'Rename database',
    anonymize: 'Anonymized copy',
}
const descriptions = {
    duplicate: 'Creates a full copy with data, views, triggers and routines under a new name.',
    rename: 'Moves every table, view, trigger and routine to a new name and removes the old database. Saved '
        + 'states move with it.',
    anonymize: 'Creates a copy in which personal data is replaced with made-up values. The original stays '
        + 'untouched and nothing leaves this server.',
}
const canSubmit = computed(() => validName.value && ! busy.value
    && (props.mode !== 'rename' || confirmText.value === props.database)
    && (props.mode !== 'anonymize' || rows.value.some((row) => row.enabled)))
const extraCandidates = computed(() => (info.value?.columns ?? []).filter((column) => ! rows.value
    .some((row) => row.table === column.table && row.column === column.column)))

const addExtra = () => {
    const column = extraCandidates.value.find((item) => `${item.table}.${item.column}` === extraColumn.value)

    if (column !== undefined) {
        rows.value.push({
            ...column,
            rule: 'clear',
            enabled: true,
        })
        extraColumn.value = ''
    }
}

const submit = async () => {
    if (! canSubmit.value) {
        return
    }

    busy.value = true
    error.value = null
    const root = base(props.connection, props.database)

    try {
        if (props.mode === 'rename') {
            await post(`${root}/rename`, {
                target: target.value,
                confirmText: confirmText.value,
            })
        } else {
            const response = await post<{
                operationId: string
            }>(`${root}/${props.mode === 'duplicate' ? 'duplicate' : 'anonymize'}`, {
                target: target.value,
                rules: rows.value.filter((row) => row.enabled).map((row) => ({
                    table: row.table,
                    column: row.column,
                    rule: row.rule,
                })),
            })
            const result = await waitForOperation(response.operationId, (operation) => {
                running.value = operation
            })

            if (result.state !== 'done') {
                throw new Error(result.error ?? `The ${props.mode} was rolled back`)
            }
        }
    } catch (failure) {
        error.value = (failure as Error).message
        busy.value = false
        running.value = null

        return
    }

    await loadDatabases(props.connection)
    emit('close')
    await router.push(`/c/${props.connection}/db/${target.value}`)
}

onMounted(async () => {
    if (props.mode === 'anonymize') {
        info.value = await get<AnonymizeInfo>(`${base(props.connection, props.database)}/anonymize`)
        rows.value = info.value.detected.map((item) => ({
            ...item,
            enabled: true,
        }))
    }

    await nextTick()
    input.value?.focus()
})
</script>

<template>
    <div class="overlay" @click.self="! busy && emit('close')">
        <form
            class="dialog"
            :class="{ wide: mode === 'anonymize' }"
            @submit.prevent="submit"
            @keydown.esc="! busy && emit('close')"
        >
            <div class="dialog-head">
                <span class="dialog-icon">
                    <ShieldCheck v-if="mode === 'anonymize'" class="icon" />
                    <PenLine v-else-if="mode === 'rename'" class="icon" />
                    <Copy v-else class="icon" />
                </span>
                <div>
                    <h3>{{ titles[mode] }}</h3>
                    <p class="muted small">{{ descriptions[mode] }}</p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" :disabled="busy" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <label class="field">
                <span class="label">{{ mode === 'rename' ? 'New name' : 'Name of the copy' }}</span>
                <input
                    ref="input"
                    v-model="target"
                    class="input mono"
                    autocomplete="off"
                    spellcheck="false"
                    :disabled="busy"
                >
            </label>

            <template v-if="mode === 'anonymize'">
                <div class="field">
                    <span class="label">Columns to replace</span>
                    <div v-if="info === null" class="skeleton" />
                    <div v-else class="rules scroll">
                        <p v-if="rows.length === 0" class="muted small empty">
                            No personal columns were recognised by name. Add them below.
                        </p>
                        <label v-for="row in rows" :key="`${row.table}.${row.column}`" class="rule">
                            <input v-model="row.enabled" type="checkbox">
                            <span class="mono column">{{ row.table }}.{{ row.column }}</span>
                            <span class="faint small type">{{ row.columnType }}</span>
                            <span class="select">
                                <select v-model="row.rule">
                                    <option v-for="rule in info.rules" :key="rule" :value="rule">
                                        {{ ruleLabels[rule] ?? rule }}
                                    </option>
                                </select>
                            </span>
                        </label>
                    </div>
                    <div v-if="info" class="add-row">
                        <span class="select grow">
                            <select v-model="extraColumn">
                                <option value="">Add another column…</option>
                                <option
                                    v-for="column in extraCandidates"
                                    :key="`${column.table}.${column.column}`"
                                    :value="`${column.table}.${column.column}`"
                                >
                                    {{ column.table }}.{{ column.column }} ({{ column.columnType }})
                                </option>
                            </select>
                        </span>
                        <button type="button" class="btn" :disabled="extraColumn === ''" @click="addExtra">Add</button>
                    </div>
                    <p class="faint small">
                        Values are replaced consistently (the same e-mail gets the same fake e-mail everywhere), NULL
                        and empty values stay empty, password hashes become the hash of „password“.
                    </p>
                </div>
            </template>

            <label v-if="mode === 'rename'" class="field">
                <span class="label">Type <code class="inline-code">{{ database }}</code> to confirm</span>
                <input v-model="confirmText" class="input mono" autocomplete="off" spellcheck="false" :disabled="busy">
            </label>

            <div v-if="running" class="progress-block">
                <div class="progress">
                    <span
                        :style="{
                            width: `${running.progress && running.progress.total > 0
                                ? (running.progress.done / running.progress.total) * 100 : 5}%`,
                        }"
                    />
                </div>
                <span class="muted small">
                    {{ running.progress?.step ?? 'Starting' }}
                    <code v-if="running.progress?.table">{{ running.progress.table }}</code>
                </span>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="actions">
                <button type="button" class="btn" :disabled="busy" @click="emit('close')">Cancel</button>
                <button type="submit" class="btn primary" :disabled="! canSubmit">
                    {{ busy ? 'Working…' : titles[mode] }}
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
    width: min(560px, 100%);
    max-height: calc(100vh - 48px);
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.dialog.wide {
    width: min(760px, 100%);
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

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.rules {
    max-height: 300px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}

.rule {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto 150px;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
}

.rule + .rule {
    border-top: 1px solid var(--border);
}

.column {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rule .select select {
    width: 100%;
    height: 28px;
}

.empty {
    padding: 10px;
    margin: 0;
}

.add-row {
    display: flex;
    gap: 8px;
}

.grow {
    flex: 1;
}

.grow select {
    width: 100%;
}

.progress-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

@media (width <= 560px) {
    .rules {
        max-height: 44dvh;
    }

    .rule {
        grid-template-columns: auto minmax(0, 1fr) auto;
        row-gap: 6px;
    }

    .rule .select {
        grid-column: 2 / 4;
    }
}
</style>
