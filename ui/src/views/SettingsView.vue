<script setup lang="ts">
import {
    CircleAlert,
    CircleCheck,
    Lock,
    Pencil,
    Plus,
    Server,
    Settings,
    SlidersHorizontal,
    Sparkles,
    Trash2,
} from 'lucide-vue-next'
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { get, post, put, remove, type SettingsConnection, type SettingsView } from '../api'
import ConnectionDialog from '../components/ConnectionDialog.vue'
import EnvironmentBadge from '../components/EnvironmentBadge.vue'
import UsersSettings from '../components/UsersSettings.vue'
import { askConfirmation } from '../confirm'
import { loadConnections, state } from '../state'

type GeneralKey = keyof SettingsView['general']

const route = useRoute()
const router = useRouter()
const view = ref<SettingsView | null>(null)
const loadError = ref<string | null>(null)
const general = reactive<Record<GeneralKey, string>>({
    queryTimeoutSeconds: '',
    resultRowLimit: '',
    keepAutoSnapshots: '',
    fullScanThreshold: '',
    instantRestoreMiB: '',
})
const generalState = ref<'idle' | 'saving' | 'saved'>('idle')
const generalError = ref<string | null>(null)
const ai = reactive({
    apiKey: '',
    model: '',
    effort: 'high',
})
const aiState = ref<'idle' | 'saving' | 'saved' | 'testing'>('idle')
const aiMessage = ref<{
    ok: boolean
    text: string
} | null>(null)
const dialog = ref<{
    connection: SettingsConnection | null
} | null>(null)
const connectionError = ref<string | null>(null)
const admin = computed(() => state.session?.admin === true)

const generalFields: Array<{
    key: GeneralKey
    label: string
    unit: string
    hint: string
}> = [
    {
        key: 'queryTimeoutSeconds',
        label: 'Query timeout',
        unit: 's',
        hint: 'Longer queries and table reads are stopped.',
    },
    {
        key: 'resultRowLimit',
        label: 'Rows in a query result',
        unit: 'rows',
        hint: 'The query editor shows at most this many rows of a result.',
    },
    {
        key: 'keepAutoSnapshots',
        label: 'Automatic states to keep',
        unit: 'states',
        hint: 'Older automatic states of a database are deleted.',
    },
    {
        key: 'fullScanThreshold',
        label: 'Full scan warning from',
        unit: 'rows',
        hint: 'The advisor flags full scans of tables larger than this.',
    },
    {
        key: 'instantRestoreMiB',
        label: 'Instant restore up to',
        unit: 'MiB',
        hint: 'MariaDB states up to this size keep a ready copy, so restoring takes a moment. '
            + 'It doubles their disk use; 0 turns it off.',
    },
]

const generalChanged = computed(() => view.value !== null && generalFields.some((field) =>
    ! view.value?.general[field.key].fixed && Number(general[field.key]) !== view.value?.general[field.key].value))

const aiChanged = computed(() => view.value !== null && (ai.apiKey !== '' || ai.model !== view.value.ai.model
    || ai.effort !== view.value.ai.effort))

const apply = async (next: SettingsView) => {
    view.value = next

    for (const field of generalFields) {
        general[field.key] = String(next.general[field.key].value)
    }

    await loadConnections()
}

const syncAi = (next: SettingsView) => {
    ai.model = next.ai.model
    ai.effort = next.ai.effort
    ai.apiKey = ''
}

const load = async () => {
    try {
        const next = await get<SettingsView>('/api/settings')
        await apply(next)
        syncAi(next)
    } catch (failure) {
        loadError.value = (failure as Error).message
    }
}

const saveGeneral = async () => {
    if (view.value === null) {
        return
    }

    generalState.value = 'saving'
    generalError.value = null
    const current = view.value

    try {
        await apply(await put<SettingsView>('/api/settings/general', Object.fromEntries(generalFields
            .filter((field) => ! current.general[field.key].fixed)
            .map((field) => [field.key, Number(general[field.key])]))))
        generalState.value = 'saved'
    } catch (failure) {
        generalError.value = (failure as Error).message
        generalState.value = 'idle'
    }
}

const saveAi = async (clearKey = false) => {
    aiState.value = 'saving'
    aiMessage.value = null

    try {
        const next = await put<SettingsView>('/api/settings/ai', {
            model: ai.model,
            effort: ai.effort,
            ...clearKey ? {
                clearKey: true,
            } : {
                apiKey: ai.apiKey,
            },
        })
        await apply(next)
        syncAi(next)
        aiState.value = 'saved'
        aiMessage.value = {
            ok: true,
            text: clearKey ? 'The key was removed.' : 'Saved.',
        }
    } catch (failure) {
        aiState.value = 'idle'
        aiMessage.value = {
            ok: false,
            text: (failure as Error).message,
        }
    }
}

const removeKey = async () => {
    const answer = await askConfirmation({
        title: 'Remove the API key?',
        message: 'Asking Claude stops working until you enter a key again.',
        action: 'Remove key',
    })

    if (answer !== null) {
        await saveAi(true)
    }
}

const testAi = async () => {
    aiState.value = 'testing'
    aiMessage.value = null

    try {
        const result = await post<{
            ok: boolean
            model: string | null
            error: string | null
        }>('/api/settings/ai/test', {
            apiKey: ai.apiKey,
            model: ai.model,
        })
        aiMessage.value = result.ok
            ? {
                ok: true,
                text: `The key works and can use ${result.model}.`,
            }
            : {
                ok: false,
                text: result.error ?? 'The key does not work.',
            }
    } catch (failure) {
        aiMessage.value = {
            ok: false,
            text: (failure as Error).message,
        }
    } finally {
        aiState.value = 'idle'
    }
}

const toggleAi = async (connection: SettingsConnection, value: boolean) => {
    connectionError.value = null

    try {
        await apply(await put<SettingsView>(`/api/settings/connections/${encodeURIComponent(connection.id)}/ai`, {
            ai: value,
        }))
    } catch (failure) {
        connectionError.value = (failure as Error).message
    }
}

const deleteConnection = async (connection: SettingsConnection) => {
    const answer = await askConfirmation({
        title: `Remove ${connection.label}?`,
        message: 'Strata forgets the connection and its saved password. The database itself stays as it is.',
        action: 'Remove',
    })

    if (answer === null) {
        return
    }

    connectionError.value = null

    try {
        await apply(await remove<SettingsView>(`/api/settings/connections/${encodeURIComponent(connection.id)}`))
    } catch (failure) {
        connectionError.value = (failure as Error).message
    }
}

const saved = async (next: SettingsView) => {
    dialog.value = null
    await apply(next)
}

const address = (connection: SettingsConnection): string => {
    if (connection.engine === 'sqlite') {
        return connection.path
    }

    const port = connection.port === null ? '' : `:${connection.port}`

    return `${connection.user === '' ? '' : `${connection.user}@`}${connection.host}${port}`
}

const origins: Record<SettingsConnection['origin'], string> = {
    file: 'From file',
    app: 'Added here',
    shadowed: 'Hidden by file',
}

onMounted(async () => {
    if (! admin.value) {
        return
    }

    await load()

    if (route.query.add !== undefined) {
        dialog.value = {
            connection: null,
        }
        await router.replace('/settings')
    }
})
</script>

<template>
    <div v-if="! admin" class="page">
        <div class="empty-state">
            <span class="empty-icon"><Lock class="icon" /></span>
            <h3>Only an administrator can change settings</h3>
            <p>Ask an administrator to change them for you.</p>
            <RouterLink to="/" class="btn">Back to connections</RouterLink>
        </div>
    </div>

    <div v-else class="page">
        <div class="page-head">
            <div class="title-row">
                <span class="title-icon"><Settings class="icon" /></span>
                <h1>Settings</h1>
            </div>
            <p class="muted">
                Changes apply right away. Values set in the connections file win and are shown locked.
            </p>
        </div>

        <div v-if="loadError" class="callout error"><CircleAlert class="icon" />{{ loadError }}</div>

        <template v-else-if="view">
            <section class="card">
                <div class="card-head">
                    <SlidersHorizontal class="icon-sm muted" />
                    <h3>Limits</h3>
                </div>
                <form class="card-body general" @submit.prevent="saveGeneral">
                    <div class="limits">
                        <label v-for="field in generalFields" :key="field.key" class="field">
                            <span class="label">
                                {{ field.label }}
                                <span
                                    v-if="view.general[field.key].fixed"
                                    class="badge locked"
                                    title="Set in the connections file"
                                >
                                    <Lock class="icon-xs" />File
                                </span>
                            </span>
                            <span class="with-unit">
                                <input
                                    v-model="general[field.key]"
                                    class="input mono"
                                    type="number"
                                    :min="view.general[field.key].min"
                                    :max="view.general[field.key].max"
                                    step="1"
                                    :disabled="view.general[field.key].fixed"
                                >
                                <span class="unit faint">{{ field.unit }}</span>
                            </span>
                            <span class="hint muted">{{ field.hint }}</span>
                        </label>
                    </div>
                    <div class="row-actions">
                        <span v-if="generalError" class="error-text small">{{ generalError }}</span>
                        <span v-else-if="generalState === 'saved' && ! generalChanged" class="saved small">
                            <CircleCheck class="icon-sm" />Saved
                        </span>
                        <span class="spacer" />
                        <button class="btn primary" :disabled="! generalChanged || generalState === 'saving'">
                            {{ generalState === 'saving' ? 'Saving…' : 'Save limits' }}
                        </button>
                    </div>
                </form>
            </section>

            <section class="card">
                <div class="card-head">
                    <Sparkles class="icon-sm muted" />
                    <h3>Claude</h3>
                    <span v-if="view.ai.keySet" class="badge success">Key set</span>
                    <span v-else class="badge">No key</span>
                </div>
                <div v-if="view.ai.fixed" class="card-body">
                    <div class="callout info">
                        <Lock class="icon" />
                        <span>
                            Claude is set in the connections file ({{ view.ai.model }}, effort {{ view.ai.effort }}).
                            Change the <code>ai</code> section there.
                        </span>
                    </div>
                </div>
                <form v-else class="card-body ai" @submit.prevent="saveAi()">
                    <p class="muted small intro">
                        Strata sends Claude only the table structure, the plan and the query with values masked,
                        and only when you ask. Turn it on for each connection below.
                    </p>
                    <div class="ai-grid">
                        <label class="field key">
                            <span class="label">API key</span>
                            <input
                                v-model="ai.apiKey"
                                class="input mono"
                                type="password"
                                autocomplete="off"
                                spellcheck="false"
                                :placeholder="view.ai.keySet ? `Saved ${view.ai.keyHint}; enter a new one to replace it`
                                    : 'sk-ant-…'"
                            >
                        </label>
                        <label class="field">
                            <span class="label">Model</span>
                            <input v-model="ai.model" class="input mono" spellcheck="false" autocomplete="off">
                        </label>
                        <div class="field">
                            <span class="label">Effort</span>
                            <div class="segmented">
                                <button
                                    v-for="effort in view.ai.efforts"
                                    :key="effort"
                                    type="button"
                                    :class="{ active: ai.effort === effort }"
                                    @click="ai.effort = effort"
                                >
                                    {{ effort }}
                                </button>
                            </div>
                        </div>
                    </div>
                    <div class="row-actions">
                        <span v-if="aiMessage" class="small" :class="aiMessage.ok ? 'saved' : 'error-text'">
                            <CircleCheck v-if="aiMessage.ok" class="icon-sm" />
                            <CircleAlert v-else class="icon-sm" />
                            {{ aiMessage.text }}
                        </span>
                        <span class="spacer" />
                        <button
                            v-if="view.ai.keySet"
                            type="button"
                            class="btn ghost danger"
                            :disabled="aiState !== 'idle' && aiState !== 'saved'"
                            @click="removeKey"
                        >
                            Remove key
                        </button>
                        <button
                            type="button"
                            class="btn"
                            :disabled="(! view.ai.keySet && ai.apiKey === '') || aiState === 'testing'"
                            @click="testAi"
                        >
                            {{ aiState === 'testing' ? 'Testing…' : 'Test key' }}
                        </button>
                        <button class="btn primary" :disabled="! aiChanged || aiState === 'saving'">
                            {{ aiState === 'saving' ? 'Saving…' : 'Save' }}
                        </button>
                    </div>
                </form>
            </section>

            <section class="card">
                <div class="card-head">
                    <Server class="icon-sm muted" />
                    <h3>Connections</h3>
                    <span class="count faint">{{ view.connections.length }}</span>
                    <span class="spacer" />
                    <button class="btn primary small" @click="dialog = { connection: null }">
                        <Plus class="icon-sm" />Add connection
                    </button>
                </div>
                <div v-if="connectionError" class="card-body">
                    <div class="callout error"><CircleAlert class="icon" />{{ connectionError }}</div>
                </div>
                <div v-if="view.connections.length === 0" class="empty-state compact">
                    <span class="empty-icon"><Server class="icon" /></span>
                    <h3>No connections yet</h3>
                    <p>Add a MariaDB, PostgreSQL or SQLite connection to start.</p>
                </div>
                <ul v-else class="connection-list">
                    <li v-for="connection in view.connections" :key="`${connection.origin}:${connection.id}`">
                        <span class="dot" :style="{ background: connection.color }" />
                        <div class="text">
                            <div class="name-row">
                                <strong>{{ connection.label }}</strong>
                                <span class="mono faint id">{{ connection.id }}</span>
                            </div>
                            <span class="mono muted address">
                                {{ address(connection) }}
                                <template v-if="connection.ssh">· SSH via {{ connection.ssh.host }}</template>
                            </span>
                            <span v-if="connection.problem" class="error-text small">{{ connection.problem }}</span>
                            <span v-if="connection.ai && ! view.ai.keySet" class="warning-text small">
                                Claude stays off until an API key is saved above.
                            </span>
                            <span v-if="connection.origin === 'shadowed'" class="muted small">
                                The connections file has a connection with the same id, so this one is not used.
                            </span>
                        </div>
                        <div class="badges">
                            <EnvironmentBadge :environment="connection.environment" />
                            <span class="badge" :class="{ accent: connection.origin === 'app' }">
                                <Lock v-if="connection.origin === 'file'" class="icon-xs" />
                                {{ origins[connection.origin] }}
                            </span>
                        </div>
                        <label
                            class="switch ai-toggle"
                            :title="connection.aiFixed ? 'Set in the connections file' : 'Allow asking Claude'"
                        >
                            <input
                                type="checkbox"
                                :checked="connection.ai"
                                :aria-label="`Allow Claude for ${connection.label}`"
                                :disabled="connection.aiFixed || connection.origin === 'shadowed'"
                                @change="toggleAi(connection, ($event.target as HTMLInputElement).checked)"
                            >
                            <span class="track" />
                            Claude
                        </label>
                        <div class="row-buttons">
                            <template v-if="connection.origin !== 'file'">
                                <button
                                    v-if="connection.origin === 'app'"
                                    class="btn ghost icon-only"
                                    :title="`Edit ${connection.label}`"
                                    @click="dialog = { connection }"
                                >
                                    <Pencil class="icon-sm" />
                                </button>
                                <button
                                    class="btn ghost icon-only danger"
                                    :title="`Remove ${connection.label}`"
                                    @click="deleteConnection(connection)"
                                >
                                    <Trash2 class="icon-sm" />
                                </button>
                            </template>
                        </div>
                    </li>
                </ul>
            </section>

            <UsersSettings :connections="view.connections" />
        </template>

        <ConnectionDialog
            v-if="dialog"
            :connection="dialog.connection"
            @close="dialog = null"
            @saved="saved"
        />
    </div>
</template>

<style scoped>
.page {
    display: flex;
    flex-direction: column;
    gap: 18px;
    max-width: 980px;
}

.page-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.page-head p {
    margin: 0;
}

.title-row {
    display: flex;
    align-items: center;
    gap: 10px;
}

.title-row h1 {
    font-size: 21px;
    font-weight: 650;
}

.title-icon {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.card-head {
    gap: 8px;
}

.card-head h3 {
    font-size: 14px;
}

.count {
    font-size: 12.5px;
}

.card-body {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.limits {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px 20px;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.label {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.hint {
    font-size: 12px;
}

.small {
    font-size: 12.5px;
}

.icon-xs {
    width: 11px;
    height: 11px;
}

.badge.locked {
    gap: 3px;
    font-weight: 500;
}

.with-unit {
    position: relative;
    display: flex;
}

.with-unit .input {
    width: 100%;
    padding-right: 56px;
}

.with-unit .input::-webkit-inner-spin-button,
.with-unit .input::-webkit-outer-spin-button {
    margin: 0;
    appearance: none;
}

.with-unit .input[type="number"] {
    appearance: textfield;
}

.with-unit .unit {
    position: absolute;
    top: 50%;
    right: 10px;
    transform: translateY(-50%);
    font-size: 12px;
    pointer-events: none;
}

.row-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.saved {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--success-text);
}

.row-actions .error-text {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.intro {
    margin: 0;
}

.ai-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 16px 20px;
}

.ai-grid .key {
    grid-column: 1 / -1;
}

.segmented {
    align-self: flex-start;
    max-width: 100%;
    overflow-x: auto;
}

.empty-state.compact {
    padding: 28px 16px;
}

.connection-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.connection-list li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto 72px;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
}

.connection-list li:first-child {
    border-top: 0;
}

.dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
}

.text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.name-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.name-row strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.id {
    font-size: 12px;
}

.address {
    overflow: hidden;
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.badges {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
}

.badges .badge {
    gap: 3px;
}

.row-buttons {
    display: flex;
    justify-content: flex-end;
    gap: 2px;
}

.warning-text {
    color: var(--warning-text);
}

.btn.danger:hover {
    color: var(--error-text);
}

@media (width <= 900px) {
    .connection-list li {
        grid-template-columns: auto minmax(0, 1fr) auto;
        grid-template-areas:
            "dot text buttons"
            ". badges toggle";
        row-gap: 8px;
    }

    .dot {
        grid-area: dot;
    }

    .text {
        grid-area: text;
    }

    .badges {
        grid-area: badges;
        justify-content: flex-start;
    }

    .ai-toggle {
        grid-area: toggle;
    }

    .row-buttons {
        grid-area: buttons;
    }
}

@media (width <= 560px) {
    .limits,
    .ai-grid {
        grid-template-columns: 1fr;
    }

    .row-actions .spacer {
        display: none;
    }

    .row-actions .btn {
        flex: 1;
    }

    .row-actions > span:first-child {
        flex-basis: 100%;
    }
}
</style>
