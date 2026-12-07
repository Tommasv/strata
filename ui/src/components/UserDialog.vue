<script setup lang="ts">
import { CircleAlert, UserRound, X } from 'lucide-vue-next'
import { computed, onMounted, reactive, ref } from 'vue'
import { post, put, type ManagedUser, type Role, type UsersView } from '../api'

const props = defineProps<{
    user: ManagedUser | null
    first: boolean
    connections: Array<{
        id: string
        label: string
    }>
}>()

const emit = defineEmits<{
    close: []
    saved: [view: UsersView]
}>()

type Choice = Role | ''

const editing = props.user !== null
const initial = props.user
const form = reactive({
    name: initial?.name ?? '',
    email: initial?.email ?? '',
    password: '',
    admin: initial?.admin ?? props.first,
    all: (initial?.access['*'] ?? (props.first ? 'write' : '')) as Choice,
    access: Object.fromEntries(props.connections.map((connection) => [
        connection.id,
        (initial?.access[connection.id] ?? '') as Choice,
    ])) as Record<string, Choice>,
})
const saving = ref(false)
const error = ref<string | null>(null)
const firstInput = ref<HTMLInputElement | null>(null)
const validName = computed(() => /^[\w.@-]{1,64}$/.test(form.name))

const roles: Array<{
    value: Choice
    label: string
}> = [
    {
        value: '',
        label: 'No access',
    },
    {
        value: 'read',
        label: 'Read',
    },
    {
        value: 'write',
        label: 'Read and write',
    },
]

const access = (): Record<string, Role> => Object.fromEntries([
    ['*', form.all],
    ...Object.entries(form.access),
].filter(([, role]) => role !== '')) as Record<string, Role>

const submit = async () => {
    saving.value = true
    error.value = null

    try {
        const payload = {
            email: form.email.trim() === '' ? null : form.email.trim(),
            admin: form.admin,
            access: access(),
            ...form.password === '' ? {} : {
                password: form.password,
            },
        }
        emit('saved', editing
            ? await put<UsersView>(`/api/settings/users/${encodeURIComponent(initial?.name ?? '')}`, payload)
            : await post<UsersView>('/api/settings/users', {
                ...payload,
                name: form.name.trim(),
            }))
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
                <span class="dialog-icon"><UserRound class="icon" /></span>
                <div>
                    <h3>
                        {{ editing ? `Edit ${initial?.name}` : first ? 'Add the first administrator' : 'Add user' }}
                    </h3>
                    <p class="muted small">
                        {{ first
                            ? 'After saving, Strata asks everyone to sign in and you are signed in as this user.'
                            : 'Users sign in with a password, a passkey they add later, or a sign-in provider.' }}
                    </p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <div class="body scroll">
                <div class="grid two">
                    <label class="field">
                        <span class="label">Name</span>
                        <input
                            ref="firstInput"
                            v-model="form.name"
                            class="input"
                            placeholder="jane"
                            autocomplete="off"
                            autocapitalize="off"
                            spellcheck="false"
                            :disabled="editing"
                            required
                        >
                        <span v-if="form.name !== '' && ! validName" class="hint error-text">
                            Letters, digits, dot, dash, underscore and @.
                        </span>
                    </label>
                    <label class="field">
                        <span class="label">E-mail <span class="faint">(for sign-in providers)</span></span>
                        <input
                            v-model="form.email"
                            class="input"
                            type="email"
                            placeholder="jane@example.com"
                            autocomplete="off"
                            spellcheck="false"
                        >
                    </label>
                </div>
                <label class="field">
                    <span class="label">
                        {{ editing ? (initial?.hasPassword ? 'New password' : 'Password') : 'Password' }}
                        <span v-if="editing" class="faint">(leave empty to keep)</span>
                        <span v-else-if="! first" class="faint">(optional with an e-mail)</span>
                    </span>
                    <input
                        v-model="form.password"
                        class="input"
                        type="password"
                        autocomplete="new-password"
                        minlength="10"
                        :required="first"
                    >
                    <span class="hint muted">
                        At least 10 characters.
                        <template v-if="editing">A new password signs the user out everywhere.</template>
                        <template v-else-if="! first">
                            Without a password the user signs in through a sign-in provider with this e-mail.
                        </template>
                    </span>
                </label>

                <label class="switch">
                    <input v-model="form.admin" type="checkbox" :disabled="first">
                    <span class="track" />
                    Administrator <span class="muted small">— manages settings and users</span>
                </label>

                <div class="field">
                    <span class="label">Access</span>
                    <div class="access">
                        <div class="access-row all">
                            <span>All connections</span>
                            <div class="segmented">
                                <button
                                    v-for="role in roles"
                                    :key="role.value"
                                    type="button"
                                    :class="{ active: form.all === role.value }"
                                    @click="form.all = role.value"
                                >
                                    {{ role.label }}
                                </button>
                            </div>
                        </div>
                        <div v-for="connection in connections" :key="connection.id" class="access-row">
                            <span class="connection">
                                {{ connection.label }} <span class="mono faint">{{ connection.id }}</span>
                            </span>
                            <div class="segmented">
                                <button
                                    v-for="role in roles"
                                    :key="role.value"
                                    type="button"
                                    :class="{ active: form.access[connection.id] === role.value }"
                                    @click="form.access[connection.id] = role.value"
                                >
                                    {{ role.value === '' ? 'As above' : role.label }}
                                </button>
                            </div>
                        </div>
                    </div>
                    <span class="hint muted">
                        A connection set here wins over “All connections”. Read-only connections stay read-only.
                    </span>
                </div>
            </div>

            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div class="foot">
                <button type="button" class="btn ghost" @click="emit('close')">Cancel</button>
                <button class="btn primary" :disabled="saving || ! validName">
                    <span v-if="saving" class="spinner" />
                    {{ editing ? 'Save' : 'Add user' }}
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
    width: min(620px, 100%);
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

.switch {
    min-height: 34px;
}

.access {
    border: 1px solid var(--border);
    border-radius: var(--radius);
}

.access-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px 8px 12px;
    border-top: 1px solid var(--border);
    font-size: 13px;
}

.access-row:first-child {
    border-top: 0;
}

.access-row.all {
    background: var(--surface-2);
    font-weight: 600;
}

.connection {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.segmented {
    flex-shrink: 0;
}

.segmented button {
    white-space: nowrap;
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

    .access-row {
        flex-direction: column;
        align-items: stretch;
        gap: 6px;
    }

    .segmented {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
    }
}
</style>
