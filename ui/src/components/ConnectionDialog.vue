<script setup lang="ts">
import { CircleAlert, CircleCheck, Plug, Server, ShieldCheck, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { post, put, type ConnectionTest, type EngineKind, type SettingsConnection, type SettingsView } from '../api'

const props = defineProps<{
    connection: SettingsConnection | null
}>()

const emit = defineEmits<{
    close: []
    saved: [view: SettingsView]
}>()

const editing = props.connection !== null
const initial = props.connection
const form = reactive({
    id: initial?.id ?? '',
    label: initial?.label ?? '',
    engine: initial?.engine ?? 'mariadb' as EngineKind,
    host: initial?.host ?? '',
    port: initial?.port === null || initial?.port === undefined ? '' : String(initial.port),
    user: initial?.user ?? '',
    password: '',
    database: initial?.database ?? '',
    path: initial?.path ?? '',
    environment: initial?.environment ?? 'local',
    mode: initial?.mode ?? 'readOnly',
    writable: (initial?.writable ?? []).join(', '),
    color: initial?.customColor ?? '',
    ai: initial?.ai ?? false,
    tunnel: initial?.ssh !== null && initial?.ssh !== undefined,
    sshHost: initial?.ssh?.host ?? '',
    sshPort: String(initial?.ssh?.port ?? 22),
    sshUser: initial?.ssh?.user ?? '',
    privateKey: '',
    passphrase: '',
    clearPassphrase: false,
    hostKey: initial?.ssh?.hostKey ?? '',
})
const saving = ref(false)
const testing = ref(false)
const error = ref<string | null>(null)
const test = ref<ConnectionTest | null>(null)
const firstInput = ref<HTMLInputElement | null>(null)
const sqlite = computed(() => form.engine === 'sqlite')
const validId = computed(() => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(form.id))
const defaultPort = computed(() => form.engine === 'postgres' ? '5432' : '3306')

const engines: Array<{
    value: EngineKind
    label: string
}> = [
    {
        value: 'mariadb',
        label: 'MariaDB',
    },
    {
        value: 'postgres',
        label: 'PostgreSQL',
    },
    {
        value: 'sqlite',
        label: 'SQLite',
    },
]

const idTouched = ref(editing)

watch(() => form.label, (label) => {
    if (! idTouched.value) {
        form.id = label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
    }
})

watch(form, () => {
    test.value = null
}, {
    deep: true,
})

const portValue = (value: string): number | null => value.trim() === '' ? null : Number(value)

const payload = () => ({
    id: form.id.trim(),
    label: form.label.trim(),
    engine: form.engine,
    host: form.host.trim(),
    port: portValue(form.port),
    user: form.user.trim(),
    ...form.password !== '' || ! editing ? {
        password: form.password,
    } : {},
    database: form.database.trim(),
    path: form.path.trim(),
    environment: form.environment,
    mode: form.mode,
    writable: form.writable.split(',').map((item) => item.trim()).filter((item) => item !== ''),
    color: form.color,
    ai: form.ai,
    ssh: form.tunnel && ! sqlite.value ? {
        host: form.sshHost.trim(),
        port: portValue(form.sshPort),
        user: form.sshUser.trim(),
        privateKey: form.privateKey,
        ...form.clearPassphrase ? {
            passphrase: null,
        } : form.passphrase !== '' || ! editing ? {
            passphrase: form.passphrase,
        } : {},
        hostKey: form.hostKey.trim(),
    } : null,
})

const runTest = async () => {
    testing.value = true
    test.value = null
    error.value = null

    try {
        test.value = await post<ConnectionTest>('/api/settings/connections/test', {
            id: initial?.id ?? null,
            connection: payload(),
        })
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        testing.value = false
    }
}

const trustHostKey = () => {
    if (test.value?.hostKey) {
        form.hostKey = test.value.hostKey
        test.value = null
    }
}

const submit = async () => {
    if (saving.value) {
        return
    }

    saving.value = true
    error.value = null

    try {
        const view = editing
            ? await put<SettingsView>(`/api/settings/connections/${encodeURIComponent(form.id)}`, payload())
            : await post<SettingsView>('/api/settings/connections', payload())
        emit('saved', view)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        saving.value = false
    }
}

onMounted(async () => {
    await nextTick()
    firstInput.value?.focus()
})
</script>

<template>
    <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
        <form class="dialog" @submit.prevent="submit">
            <div class="dialog-head">
                <span class="dialog-icon"><Server class="icon" /></span>
                <div>
                    <h3>{{ editing ? `Edit ${initial?.label}` : 'Add connection' }}</h3>
                    <p class="muted small">
                        Passwords and keys are stored encrypted in the data directory and never shown again.
                    </p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <div class="body scroll">
                <div class="segmented engine">
                    <button
                        v-for="item in engines"
                        :key="item.value"
                        type="button"
                        :class="{ active: form.engine === item.value }"
                        @click="form.engine = item.value"
                    >
                        {{ item.label }}
                    </button>
                </div>

                <div class="grid two">
                    <label class="field">
                        <span class="label">Name</span>
                        <input
                            ref="firstInput"
                            v-model="form.label"
                            class="input"
                            placeholder="Staging"
                            autocomplete="off"
                        >
                    </label>
                    <label class="field">
                        <span class="label">Id <span class="faint">(in URLs, cannot change)</span></span>
                        <input
                            v-model="form.id"
                            class="input mono"
                            placeholder="staging"
                            autocomplete="off"
                            spellcheck="false"
                            :disabled="editing"
                            @input="idTouched = true"
                        >
                        <span v-if="form.id !== '' && ! validId" class="hint error-text">
                            Letters, digits, dash and underscore.
                        </span>
                    </label>
                </div>

                <label v-if="sqlite" class="field">
                    <span class="label">Database file or folder</span>
                    <input
                        v-model="form.path"
                        class="input mono"
                        placeholder="/app/data/sqlite"
                        autocomplete="off"
                        spellcheck="false"
                    >
                    <span class="hint muted">A path inside the Strata container.</span>
                </label>
                <template v-else>
                    <div class="grid host">
                        <label class="field">
                            <span class="label">Host</span>
                            <input
                                v-model="form.host"
                                class="input mono"
                                placeholder="db.example.com"
                                autocomplete="off"
                                spellcheck="false"
                            >
                        </label>
                        <label class="field">
                            <span class="label">Port</span>
                            <input
                                v-model="form.port"
                                class="input mono"
                                inputmode="numeric"
                                :placeholder="defaultPort"
                                autocomplete="off"
                            >
                        </label>
                    </div>
                    <div class="grid two">
                        <label class="field">
                            <span class="label">User</span>
                            <input
                                v-model="form.user"
                                class="input mono"
                                :placeholder="form.engine === 'postgres' ? 'postgres' : 'root'"
                                autocomplete="off"
                                spellcheck="false"
                            >
                        </label>
                        <label class="field">
                            <span class="label">Password</span>
                            <input
                                v-model="form.password"
                                class="input"
                                type="password"
                                autocomplete="new-password"
                                :placeholder="editing && initial?.passwordSet ? 'Saved; leave empty to keep' : ''"
                            >
                        </label>
                    </div>
                    <label v-if="form.engine === 'postgres'" class="field">
                        <span class="label">Database</span>
                        <input
                            v-model="form.database"
                            class="input mono"
                            placeholder="postgres"
                            autocomplete="off"
                            spellcheck="false"
                        >
                    </label>
                </template>

                <div class="grid two">
                    <div class="field">
                        <span class="label">Environment</span>
                        <div class="segmented">
                            <button
                                v-for="item in ['local', 'staging', 'production'] as const"
                                :key="item"
                                type="button"
                                :class="{ active: form.environment === item }"
                                @click="form.environment = item"
                            >
                                {{ item[0].toUpperCase() + item.slice(1) }}
                            </button>
                        </div>
                    </div>
                    <div class="field">
                        <span class="label">Access</span>
                        <div class="segmented">
                            <button
                                type="button"
                                :class="{ active: form.mode === 'readOnly' }"
                                @click="form.mode = 'readOnly'"
                            >
                                Read-only
                            </button>
                            <button
                                type="button"
                                :class="{ active: form.mode === 'readWrite' }"
                                @click="form.mode = 'readWrite'"
                            >
                                Read-write
                            </button>
                        </div>
                    </div>
                </div>

                <label v-if="form.mode === 'readWrite' && form.environment !== 'local'" class="field">
                    <span class="label">Writable databases</span>
                    <input
                        v-model="form.writable"
                        class="input mono"
                        placeholder="app_*, scratch"
                        autocomplete="off"
                        spellcheck="false"
                    >
                    <span class="hint muted">
                        Outside local, only these databases can be changed. Separate patterns with commas.
                    </span>
                </label>

                <div class="grid two">
                    <div class="field">
                        <span class="label">Colour</span>
                        <div class="colour">
                            <input
                                type="color"
                                :value="form.color === '' ? '#5b5bd6' : form.color"
                                @input="form.color = ($event.target as HTMLInputElement).value"
                            >
                            <span class="mono muted">{{ form.color === '' ? 'by environment' : form.color }}</span>
                            <button
                                v-if="form.color !== ''"
                                type="button"
                                class="btn ghost small"
                                @click="form.color = ''"
                            >
                                Reset
                            </button>
                        </div>
                    </div>
                    <div class="field">
                        <span class="label">Claude</span>
                        <label class="switch">
                            <input v-model="form.ai" type="checkbox">
                            <span class="track" />
                            Allow asking Claude about queries
                        </label>
                    </div>
                </div>

                <section v-if="! sqlite" class="tunnel">
                    <label class="switch">
                        <input v-model="form.tunnel" type="checkbox">
                        <span class="track" />
                        Connect through an SSH tunnel
                    </label>
                    <template v-if="form.tunnel">
                        <div class="grid host">
                            <label class="field">
                                <span class="label">SSH host</span>
                                <input
                                    v-model="form.sshHost"
                                    class="input mono"
                                    placeholder="bastion.example.com"
                                    autocomplete="off"
                                    spellcheck="false"
                                >
                            </label>
                            <label class="field">
                                <span class="label">Port</span>
                                <input v-model="form.sshPort" class="input mono" inputmode="numeric" placeholder="22">
                            </label>
                        </div>
                        <label class="field">
                            <span class="label">SSH user</span>
                            <input
                                v-model="form.sshUser"
                                class="input mono"
                                placeholder="deploy"
                                autocomplete="off"
                                spellcheck="false"
                            >
                        </label>
                        <label class="field">
                            <span class="label">Private key</span>
                            <textarea
                                v-model="form.privateKey"
                                class="input mono key"
                                rows="4"
                                spellcheck="false"
                                :placeholder="initial?.ssh?.keySet
                                    ? 'Saved; paste a new key to replace it'
                                    : '-----BEGIN OPENSSH PRIVATE KEY-----'"
                            />
                        </label>
                        <div class="grid two">
                            <label class="field">
                                <span class="label">Key passphrase <span class="faint">(optional)</span></span>
                                <input
                                    v-model="form.passphrase"
                                    class="input"
                                    type="password"
                                    autocomplete="new-password"
                                    :disabled="form.clearPassphrase"
                                    :placeholder="initial?.ssh?.passphraseSet ? 'Saved; leave empty to keep' : ''"
                                >
                                <label v-if="initial?.ssh?.passphraseSet" class="check small">
                                    <input v-model="form.clearPassphrase" type="checkbox">
                                    Remove the saved passphrase
                                </label>
                            </label>
                            <label class="field">
                                <span class="label">Host key</span>
                                <input
                                    v-model="form.hostKey"
                                    class="input mono"
                                    placeholder="SHA256:…"
                                    autocomplete="off"
                                    spellcheck="false"
                                >
                                <span class="hint muted">Test the connection to see the key the server presents.</span>
                            </label>
                        </div>
                    </template>
                </section>
            </div>

            <div v-if="test?.ok" class="callout success">
                <CircleCheck class="icon" />
                Connected. The server shows {{ test.databases }} {{ test.databases === 1 ? 'database' : 'databases' }}.
            </div>
            <div v-else-if="test" class="callout error">
                <CircleAlert class="icon" />
                <div class="result">
                    <span>{{ test.error }}</span>
                    <button v-if="test.hostKey" type="button" class="btn small" @click="trustHostKey">
                        <ShieldCheck class="icon-sm" />Trust {{ test.hostKey }}
                    </button>
                </div>
            </div>
            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="actions">
                <button type="button" class="btn" :disabled="testing" @click="runTest">
                    <Plug class="icon-sm" />{{ testing ? 'Testing…' : 'Test connection' }}
                </button>
                <span class="spacer" />
                <button type="button" class="btn" @click="emit('close')">Cancel</button>
                <button type="submit" class="btn primary" :disabled="saving || ! validId">
                    {{ saving ? 'Saving…' : editing ? 'Save changes' : 'Add connection' }}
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
    width: min(640px, 100%);
    max-height: calc(100dvh - 48px);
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

.body {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-height: 0;
    margin: 0 -20px;
    padding: 2px 20px;
}

.grid {
    display: grid;
    gap: 12px;
}

.grid.two {
    grid-template-columns: 1fr 1fr;
}

.grid.host {
    grid-template-columns: 1fr 110px;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.hint {
    font-size: 12px;
}

.segmented {
    align-self: flex-start;
    max-width: 100%;
    overflow-x: auto;
}

.segmented button {
    white-space: nowrap;
}

.segmented.engine {
    align-self: stretch;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
}

.colour {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 34px;
}

.colour input[type="color"] {
    width: 34px;
    height: 30px;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    cursor: pointer;
}

.switch {
    min-height: 34px;
}

.tunnel {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
}

.key {
    resize: vertical;
    min-height: 84px;
    font-size: 12px;
    line-height: 1.45;
}

.check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-2);
    cursor: pointer;
}

.result {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
}

.actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

@media (width <= 560px) {
    .body {
        margin: 0 -16px;
        padding: 2px 16px;
    }

    .grid.two {
        grid-template-columns: 1fr;
    }

    .grid.host {
        grid-template-columns: 1fr 90px;
    }

    .segmented.engine {
        grid-template-columns: 1fr;
    }

    .actions .spacer {
        display: none;
    }

    .actions .btn {
        flex: 1;
    }
}
</style>
