<script setup lang="ts">
import { CircleAlert, CircleCheck, Copy, KeyRound, X } from 'lucide-vue-next'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { post, put, type ManagedProvider, type Role, type UsersView } from '../api'

const props = defineProps<{
    provider: ManagedProvider | null
    callbackBase: string
}>()

const emit = defineEmits<{
    close: []
    saved: [view: UsersView]
}>()

type Preset = {
    key: string
    label: string
    type: 'oidc' | 'github'
    issuer: string
    hint: string
}

const presets: Preset[] = [
    {
        key: 'google',
        label: 'Google',
        type: 'oidc',
        issuer: 'https://accounts.google.com',
        hint: 'Google Cloud console → APIs & Services → Credentials → OAuth client ID (Web application).',
    },
    {
        key: 'microsoft',
        label: 'Microsoft',
        type: 'oidc',
        issuer: 'https://login.microsoftonline.com/TENANT-ID/v2.0',
        hint: 'Microsoft Entra ID → App registrations → New registration (Web). Replace TENANT-ID.',
    },
    {
        key: 'github',
        label: 'GitHub',
        type: 'github',
        issuer: 'https://github.com',
        hint: 'GitHub → Settings → Developer settings → OAuth Apps. For GitHub Enterprise use its URL.',
    },
    {
        key: 'gitlab',
        label: 'GitLab',
        type: 'oidc',
        issuer: 'https://gitlab.com',
        hint: 'GitLab → Preferences → Applications, scopes openid, email and profile.',
    },
    {
        key: 'keycloak',
        label: 'Keycloak',
        type: 'oidc',
        issuer: 'https://keycloak.example.com/realms/REALM',
        hint: 'Keycloak → Clients → Create client (OpenID Connect, client authentication on).',
    },
    {
        key: 'other',
        label: 'Other',
        type: 'oidc',
        issuer: '',
        hint: 'Any OpenID Connect provider: Authentik, Okta, Auth0, Zitadel, Dex… Use its issuer URL.',
    },
]

const editing = props.provider !== null
const initial = props.provider
const preset = ref<Preset | null>(null)
const form = reactive({
    type: initial?.type ?? 'oidc' as 'oidc' | 'github',
    label: initial?.label ?? '',
    id: initial?.id ?? '',
    issuer: initial?.issuer ?? '',
    clientId: initial?.clientId ?? '',
    clientSecret: '',
    scopes: initial?.scopes ?? '',
    allowedDomains: (initial?.allowedDomains ?? []).join(', '),
    createUsers: initial?.createUsers ?? false,
    newUserRole: (initial?.newUserAccess['*'] ?? 'read') as Role | '',
})
const saving = ref(false)
const error = ref<string | null>(null)
const copied = ref(false)
const idTouched = ref(editing)
const firstInput = ref<HTMLInputElement | null>(null)
const validId = computed(() => /^[a-z0-9][a-z0-9-]{0,31}$/.test(form.id))
const callbackUrl = computed(() => `${props.callbackBase}${form.id === '' ? 'ID' : form.id}/callback`)
const domains = computed(() => form.allowedDomains.split(/[\s,]+/).map((item) => item.trim())
    .filter((item) => item !== ''))

watch(() => form.label, (label) => {
    if (! idTouched.value) {
        form.id = label.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
    }
})

const choose = (item: Preset) => {
    preset.value = item
    form.type = item.type
    form.issuer = item.type === 'github' ? '' : item.issuer
    form.scopes = ''

    if (item.key !== 'other') {
        form.label = item.label
    }
}

const copy = async () => {
    await navigator.clipboard.writeText(callbackUrl.value)
    copied.value = true
    setTimeout(() => {
        copied.value = false
    }, 2000)
}

const submit = async () => {
    saving.value = true
    error.value = null

    try {
        const payload = {
            id: form.id,
            label: form.label.trim(),
            type: form.type,
            issuer: form.issuer.trim(),
            clientId: form.clientId.trim(),
            clientSecret: form.clientSecret,
            scopes: form.scopes.trim(),
            allowedDomains: domains.value,
            createUsers: form.createUsers,
            newUserAccess: form.newUserRole === '' ? {} : {
                '*': form.newUserRole,
            },
        }
        emit('saved', editing
            ? await put<UsersView>(`/api/settings/sso/${encodeURIComponent(initial?.id ?? '')}`, payload)
            : await post<UsersView>('/api/settings/sso', payload))
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        saving.value = false
    }
}

onMounted(() => firstInput.value?.focus())
</script>

<template>
    <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
        <form class="dialog" @submit.prevent="submit">
            <div class="dialog-head">
                <span class="dialog-icon"><KeyRound class="icon" /></span>
                <div>
                    <h3>{{ editing ? `Edit ${initial?.label}` : 'Add sign-in provider' }}</h3>
                    <p class="muted small">
                        Let people sign in with an account they already have. The client secret is stored
                        encrypted and never shown again.
                    </p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <div class="body scroll">
                <div v-if="! editing" class="presets">
                    <button
                        v-for="item in presets"
                        :key="item.key"
                        type="button"
                        class="preset"
                        :class="{ active: preset?.key === item.key }"
                        @click="choose(item)"
                    >
                        {{ item.label }}
                    </button>
                </div>
                <p v-if="preset" class="muted small intro">{{ preset.hint }}</p>

                <div class="step">
                    <span class="step-number">1</span>
                    <div class="step-body">
                        <span class="label">Register Strata at the provider with this redirect (callback) URL</span>
                        <div class="callback">
                            <span class="mono">{{ callbackUrl }}</span>
                            <button type="button" class="btn small" @click="copy">
                                <CircleCheck v-if="copied" class="icon-sm" />
                                <Copy v-else class="icon-sm" />
                                {{ copied ? 'Copied' : 'Copy' }}
                            </button>
                        </div>
                        <span class="hint muted">
                            Open Strata at its public address before copying; the URL follows the address in the
                            browser.
                        </span>
                    </div>
                </div>

                <div class="step">
                    <span class="step-number">2</span>
                    <div class="step-body">
                        <span class="label">Fill in what the provider gave you</span>
                        <div class="grid two">
                            <label class="field">
                                <span class="label">Button label</span>
                                <input
                                    ref="firstInput"
                                    v-model="form.label"
                                    class="input"
                                    placeholder="Company login"
                                    autocomplete="off"
                                    required
                                >
                            </label>
                            <label class="field">
                                <span class="label">Id <span class="faint">(in the callback URL)</span></span>
                                <input
                                    v-model="form.id"
                                    class="input mono"
                                    placeholder="company"
                                    autocomplete="off"
                                    spellcheck="false"
                                    :disabled="editing"
                                    required
                                    @input="idTouched = true"
                                >
                                <span v-if="form.id !== '' && ! validId" class="hint error-text">
                                    Lowercase letters, digits and dashes.
                                </span>
                            </label>
                        </div>
                        <div class="segmented type">
                            <button
                                type="button"
                                :class="{ active: form.type === 'oidc' }"
                                :disabled="editing"
                                @click="form.type = 'oidc'"
                            >
                                OpenID Connect
                            </button>
                            <button
                                type="button"
                                :class="{ active: form.type === 'github' }"
                                :disabled="editing"
                                @click="form.type = 'github'"
                            >
                                GitHub
                            </button>
                        </div>
                        <label class="field">
                            <span class="label">
                                {{ form.type === 'github' ? 'GitHub Enterprise URL' : 'Issuer URL' }}
                                <span v-if="form.type === 'github'" class="faint">(empty for github.com)</span>
                            </span>
                            <input
                                v-model="form.issuer"
                                class="input mono"
                                :placeholder="form.type === 'github' ? 'https://github.example.com'
                                    : 'https://login.example.com/realms/main'"
                                autocomplete="off"
                                spellcheck="false"
                                :required="form.type === 'oidc'"
                            >
                        </label>
                        <div class="grid two">
                            <label class="field">
                                <span class="label">Client id</span>
                                <input
                                    v-model="form.clientId"
                                    class="input mono"
                                    autocomplete="off"
                                    spellcheck="false"
                                    required
                                >
                            </label>
                            <label class="field">
                                <span class="label">
                                    Client secret
                                    <span v-if="initial?.secretSet" class="faint">(leave empty to keep)</span>
                                </span>
                                <input
                                    v-model="form.clientSecret"
                                    class="input mono"
                                    type="password"
                                    autocomplete="new-password"
                                    :required="! initial?.secretSet"
                                >
                            </label>
                        </div>
                        <label class="field">
                            <span class="label">Scopes <span class="faint">(optional)</span></span>
                            <input
                                v-model="form.scopes"
                                class="input mono"
                                :placeholder="form.type === 'github' ? 'read:user user:email' : 'openid email profile'"
                                autocomplete="off"
                                spellcheck="false"
                            >
                        </label>
                    </div>
                </div>

                <div class="step">
                    <span class="step-number">3</span>
                    <div class="step-body">
                        <span class="label">Decide who may sign in</span>
                        <label class="field">
                            <span class="label">Allowed e-mail domains <span class="faint">(optional)</span></span>
                            <input
                                v-model="form.allowedDomains"
                                class="input mono"
                                placeholder="example.com, example.org"
                                autocomplete="off"
                                spellcheck="false"
                            >
                            <span class="hint muted">
                                Without domains, only users already in Strata with a matching verified e-mail can
                                sign in.
                            </span>
                        </label>
                        <label class="switch" :title="domains.length === 0 ? 'Set allowed domains first' : ''">
                            <input v-model="form.createUsers" type="checkbox" :disabled="domains.length === 0">
                            <span class="track" />
                            Create users on their first sign-in
                        </label>
                        <div v-if="form.createUsers && domains.length > 0" class="field">
                            <span class="label">New users get</span>
                            <div class="segmented">
                                <button
                                    type="button"
                                    :class="{ active: form.newUserRole === '' }"
                                    @click="form.newUserRole = ''"
                                >
                                    No access
                                </button>
                                <button
                                    type="button"
                                    :class="{ active: form.newUserRole === 'read' }"
                                    @click="form.newUserRole = 'read'"
                                >
                                    Read
                                </button>
                                <button
                                    type="button"
                                    :class="{ active: form.newUserRole === 'write' }"
                                    @click="form.newUserRole = 'write'"
                                >
                                    Read and write
                                </button>
                            </div>
                            <span class="hint muted">On all connections. Change it per user later.</span>
                        </div>
                    </div>
                </div>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="foot">
                <button type="button" class="btn ghost" @click="emit('close')">Cancel</button>
                <button class="btn primary" :disabled="saving || ! validId">
                    <span v-if="saving" class="spinner" />
                    {{ editing ? 'Save' : 'Add provider' }}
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
    width: min(660px, 100%);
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

.intro {
    margin: -4px 0 0;
    line-height: 1.5;
}

.body {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    margin: 0 -20px;
    padding: 2px 20px;
}

.presets {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.preset {
    height: 30px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text-2);
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
}

.preset:hover {
    border-color: var(--border-strong);
    color: var(--text);
}

.preset.active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
}

.step {
    display: flex;
    gap: 12px;
}

.step-number {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-2);
    font-size: 12px;
    font-weight: 650;
    flex-shrink: 0;
}

.step-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.callback {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: 12.5px;
}

.callback .mono {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
}

.grid {
    display: grid;
    gap: 12px;
}

.grid.two {
    grid-template-columns: 1fr 1fr;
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

.switch {
    min-height: 34px;
}

.foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

@media (width <= 560px) {
    .overlay {
        padding: 12px;
    }

    .grid.two {
        grid-template-columns: 1fr;
    }

    .callback {
        flex-direction: column;
        align-items: stretch;
    }
}
</style>
