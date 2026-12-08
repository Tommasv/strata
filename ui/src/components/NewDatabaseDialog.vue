<script setup lang="ts">
import { ChevronDown, CircleAlert, CircleCheck, Database, FileUp, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { get, post, uploadSql, type ImportResult } from '../api'
import AnonymizeReport from './AnonymizeReport.vue'
import { bytes } from '../format'
import { featuresOf, loadDatabases } from '../state'

const props = defineProps<{
    connection: string
}>()

const emit = defineEmits<{
    close: []
}>()

type Collation = {
    name: string
    charset: string
    isDefault: boolean
}

const router = useRouter()
const name = ref('')
const collation = ref('utf8mb4_unicode_ci')
const collations = ref<Collation[]>([])
const file = ref<File | null>(null)
const dragging = ref(false)
const step = ref<'form' | 'creating' | 'importing' | 'done'>('form')
const closable = computed(() => step.value === 'form' || step.value === 'done')
const anonymize = ref(false)
const anonymizedState = ref(true)
const rulesFile = ref<File | null>(null)
const anonymized = ref<ImportResult | null>(null)
const anonymizing = ref(false)
const uploaded = ref(0)
const imported = ref<number | null>(null)
const currentTable = ref<string | null>(null)
const error = ref<string | null>(null)
const nameInput = ref<HTMLInputElement | null>(null)
const validName = computed(() => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name.value))
const percent = computed(() => file.value === null || file.value.size === 0
    ? 0
    : Math.min(100, Math.round(((imported.value ?? uploaded.value) / file.value.size) * 100)))

const pick = (event: Event) => {
    file.value = (event.target as HTMLInputElement).files?.[0] ?? null
}

const drop = (event: DragEvent) => {
    dragging.value = false
    file.value = event.dataTransfer?.files[0] ?? null
}

const submit = async () => {
    if (! validName.value || step.value !== 'form') {
        return
    }

    error.value = null
    step.value = 'creating'
    const target = name.value

    try {
        await post(`/api/c/${encodeURIComponent(props.connection)}/databases`, {
            name: target,
            collation: collation.value,
        })
    } catch (failure) {
        error.value = (failure as Error).message
        step.value = 'form'

        return
    }

    await loadDatabases(props.connection)

    if (file.value !== null) {
        step.value = 'importing'

        try {
            const result = await uploadSql(props.connection, target, file.value, {
                saveState: false,
                anonymize: featuresOf(props.connection).anonymize && anonymize.value,
                rulesFile: rulesFile.value,
                anonymizedState: anonymizedState.value,
                onUpload: (loaded) => {
                    uploaded.value = loaded
                },
                onProgress: (progress) => {
                    imported.value = progress.bytes
                    currentTable.value = progress.table
                    anonymizing.value = progress.anonymizing === true
                },
            })
            anonymized.value = result.anonymized === undefined ? null : result
        } catch (failure) {
            error.value = `The database was created, but the import failed: ${(failure as Error).message}`
            step.value = 'form'
            await loadDatabases(props.connection)

            return
        }

        await loadDatabases(props.connection)

        if (anonymize.value && featuresOf(props.connection).anonymize) {
            step.value = 'done'

            return
        }
    }

    await open()
}

const open = async () => {
    emit('close')
    await router.push(`/c/${props.connection}/db/${name.value}`)
}

onMounted(async () => {
    collations.value = await get<Collation[]>(`/api/c/${encodeURIComponent(props.connection)}/collations`)

    if (! collations.value.some((item) => item.name === collation.value)) {
        collation.value = collations.value.find((item) => item.isDefault)?.name ?? collations.value[0]?.name ?? ''
    }

    await nextTick()
    nameInput.value?.focus()
})
</script>

<template>
    <div class="overlay" @click.self="closable && emit('close')" @keydown.esc="closable && emit('close')">
        <form class="dialog" @submit.prevent="submit">
            <div class="dialog-head">
                <span class="dialog-icon"><Database class="icon" /></span>
                <div>
                    <h3>New database</h3>
                    <p class="muted small">Create an empty database and optionally import an SQL dump into it.</p>
                </div>
                <span class="spacer" />
                <button
                    type="button"
                    class="btn ghost icon-only"
                    title="Close"
                    :disabled="! closable"
                    @click="emit('close')"
                >
                    <X class="icon-sm" />
                </button>
            </div>

            <label class="field">
                <span class="label">Name</span>
                <input
                    ref="nameInput"
                    v-model="name"
                    class="input mono"
                    placeholder="my_project"
                    autocomplete="off"
                    spellcheck="false"
                    :disabled="step !== 'form'"
                >
                <span v-if="name !== '' && ! validName" class="hint error-text">
                    Letters, digits, underscores and dashes, at most 64 characters.
                </span>
            </label>

            <label v-if="featuresOf(props.connection).collations" class="field">
                <span class="label">Collation</span>
                <span class="select">
                    <select v-model="collation" :disabled="step !== 'form'">
                        <option v-for="item in collations" :key="item.name" :value="item.name">
                            {{ item.name }}{{ item.isDefault ? ' (default)' : '' }}
                        </option>
                    </select>
                    <ChevronDown class="icon-sm chevron" />
                </span>
            </label>

            <div class="field">
                <span class="label">Import <span class="faint">(optional)</span></span>
                <label
                    class="drop"
                    :class="{ dragging, chosen: file !== null }"
                    @dragover.prevent="dragging = true"
                    @dragleave="dragging = false"
                    @drop.prevent="drop"
                >
                    <input type="file" accept=".sql,.gz,.zst" :disabled="step !== 'form'" @change="pick">
                    <FileUp class="icon" />
                    <span v-if="file">
                        <strong>{{ file.name }}</strong>
                        <span class="muted"> · {{ bytes(file.size) }}</span>
                    </span>
                    <span v-else>Drop a .sql, .sql.gz or .sql.zst file here, or click to choose</span>
                    <button
                        v-if="file && step === 'form'"
                        type="button"
                        class="btn ghost icon-only"
                        title="Remove file"
                        @click.prevent="file = null"
                    >
                        <X class="icon-sm" />
                    </button>
                </label>
            </div>

            <label v-if="file && featuresOf(props.connection).anonymize" class="switch">
                <input v-model="anonymize" type="checkbox" :disabled="step !== 'form'">
                <span class="track" />
                Replace personal data before it is stored
            </label>

            <template v-if="file && anonymize && featuresOf(props.connection).anonymize && step === 'form'">
                <label class="rules-file">
                    <input
                        type="file"
                        accept=".yaml,.yml"
                        @change="rulesFile = ($event.target as HTMLInputElement).files?.[0] ?? null"
                    >
                    <FileUp class="icon-sm" />
                    <span v-if="rulesFile">Rules: <strong>{{ rulesFile.name }}</strong></span>
                    <span v-else>Rules file <span class="faint">(optional, strata-anonymize.yaml)</span></span>
                </label>
                <label class="switch">
                    <input v-model="anonymizedState" type="checkbox">
                    <span class="track" />
                    Save the result as a state
                </label>
                <p class="faint small">
                    The dump goes into a hidden working database; e-mails, names, phones, addresses, company and VAT
                    IDs, bank accounts, passwords and tokens get made-up values there before the tables move here.
                </p>
            </template>

            <div v-if="step === 'done' && ! anonymized?.anonymized" class="callout success">
                <CircleCheck class="icon" />
                <span>Imported.</span>
            </div>
            <AnonymizeReport
                v-if="step === 'done' && anonymized?.anonymized"
                :report="anonymized.anonymized"
                :database="name"
                :state-saved="anonymized.stateSaved ?? null"
                :state-error="anonymized.stateError ?? null"
            />

            <div v-if="step === 'importing'" class="progress-block">
                <div class="progress"><span :style="{ width: `${percent}%` }" /></div>
                <span class="muted small">
                    <template v-if="anonymizing">Anonymizing personal data…</template>
                    <template v-else>
                        {{ imported === null ? `Uploading ${percent} %` : `Importing ${percent} %` }}
                    </template>
                    <template v-if="currentTable && ! anonymizing">· table <code>{{ currentTable }}</code></template>
                </span>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div v-if="step === 'done'" class="actions">
                <button type="button" class="btn primary" @click="open">Open {{ name }}</button>
            </div>
            <div v-else class="actions">
                <button type="button" class="btn" :disabled="step !== 'form'" @click="emit('close')">Cancel</button>
                <button type="submit" class="btn primary" :disabled="! validName || step !== 'form'">
                    <template v-if="step === 'creating'">Creating…</template>
                    <template v-else-if="step === 'importing'">Importing…</template>
                    <template v-else>{{ file ? 'Create and import' : 'Create database' }}</template>
                </button>
            </div>
        </form>
    </div>
</template>

<style scoped>
.rules-file {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    font-size: 13px;
}

.rules-file input {
    display: none;
}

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
    width: min(600px, 100%);
    max-height: calc(100dvh - 48px);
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

.hint {
    font-size: 12px;
}

.select select {
    width: 100%;
}

.drop {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 64px;
    padding: 12px 14px;
    border: 1.5px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 13px;
    cursor: pointer;
}

.drop:hover,
.drop.dragging {
    border-color: var(--accent);
    color: var(--text);
}

.drop.chosen {
    border-style: solid;
    color: var(--text-2);
}

.drop input {
    position: absolute;
    opacity: 0;
    width: 1px;
    height: 1px;
}

.drop .btn {
    margin-left: auto;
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
</style>
