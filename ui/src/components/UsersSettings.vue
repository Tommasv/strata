<script setup lang="ts">
import {
    CircleAlert,
    Fingerprint,
    KeyRound,
    Link2,
    Lock,
    Pencil,
    Plus,
    ShieldCheck,
    ShieldOff,
    Smartphone,
    Trash2,
    UserRound,
    Users,
} from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { get, post, put, remove, type ManagedProvider, type ManagedUser, type UsersView } from '../api'
import { askConfirmation } from '../confirm'
import { loadSession } from '../state'
import ProviderDialog from './ProviderDialog.vue'
import UserDialog from './UserDialog.vue'

const props = defineProps<{
    connections: Array<{
        id: string
        label: string
    }>
}>()

const view = ref<UsersView | null>(null)
const error = ref<string | null>(null)
const userDialog = ref<{
    user: ManagedUser | null
} | null>(null)
const providerDialog = ref<{
    provider: ManagedProvider | null
} | null>(null)
const first = computed(() => view.value?.users.length === 0)

const load = async () => {
    try {
        view.value = await get<UsersView>('/api/settings/users')
        error.value = null
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const savedUser = async (next: UsersView) => {
    const wasFirst = first.value
    view.value = next
    userDialog.value = null

    if (wasFirst) {
        await loadSession()
        window.location.reload()
    }
}

const savedProvider = (next: UsersView) => {
    view.value = next
    providerDialog.value = null
}

const run = async (work: () => Promise<UsersView>) => {
    try {
        view.value = await work()
        error.value = null
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const deleteUser = async (user: ManagedUser) => {
    const answer = await askConfirmation({
        title: `Delete ${user.name}?`,
        message: 'The user is signed out and loses their passkeys, authenticator app and connected sign-ins.',
        action: 'Delete',
        expected: null,
    })

    if (answer !== null) {
        await run(() => remove<UsersView>(`/api/settings/users/${encodeURIComponent(user.name)}`))
    }
}

const resetSecondFactor = async (user: ManagedUser) => {
    const answer = await askConfirmation({
        title: `Reset the second step of ${user.name}?`,
        message: 'Their authenticator app, recovery codes and passkeys are removed and they are signed out. '
            + 'Do this only after you have confirmed who is asking.',
        action: 'Reset',
        expected: null,
    })

    if (answer !== null) {
        await run(() => post<UsersView>(`/api/settings/users/${encodeURIComponent(user.name)}/reset-second-factor`))
    }
}

const setRequired = (value: boolean) => run(() => put<UsersView>('/api/settings/security', {
    requireSecondFactor: value,
}))

const deleteProvider = async (provider: ManagedProvider) => {
    const answer = await askConfirmation({
        title: `Remove ${provider.label}?`,
        message: 'Nobody can sign in with it any more and its connected accounts are forgotten. Users with a '
            + 'password or a passkey keep those.',
        action: 'Remove',
        expected: null,
    })

    if (answer !== null) {
        await run(() => remove<UsersView>(`/api/settings/sso/${encodeURIComponent(provider.id)}`))
    }
}

const connectionLabel = (id: string) => props.connections.find((item) => item.id === id)?.label ?? id

const accessText = (user: ManagedUser): string => {
    const entries = Object.entries(user.access)

    if (entries.length === 0) {
        return 'No access'
    }

    return entries.map(([id, role]) => `${id === '*' ? 'All' : connectionLabel(id)}: `
        + `${role === 'write' ? 'read and write' : 'read'}`).join(' · ')
}

onMounted(load)
</script>

<template>
    <section class="card">
        <div class="card-head">
            <Users class="icon-sm muted" />
            <h3>Users</h3>
            <span v-if="view" class="count faint">{{ view.users.length }}</span>
            <span class="spacer" />
            <button
                v-if="view"
                class="btn primary small"
                @click="userDialog = { user: null }"
            >
                <Plus class="icon-sm" />{{ first ? 'Add administrator' : 'Add user' }}
            </button>
        </div>
        <div v-if="error" class="card-body">
            <div class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        </div>
        <div v-if="view && first" class="empty-state compact">
            <span class="empty-icon"><ShieldOff class="icon" /></span>
            <h3>Anyone who can open Strata can use it</h3>
            <p>Add the first administrator to turn on signing in. You are signed in as them right away.</p>
        </div>
        <ul v-else-if="view" class="user-list">
            <li v-for="user in view.users" :key="user.name">
                <span class="avatar"><UserRound class="icon-sm" /></span>
                <div class="text">
                    <div class="name-row">
                        <strong>{{ user.name }}</strong>
                        <span v-if="user.name === view.me" class="faint small">you</span>
                        <span v-if="user.email" class="muted small email">{{ user.email }}</span>
                    </div>
                    <span class="muted small access">{{ accessText(user) }}</span>
                </div>
                <div class="badges">
                    <span v-if="user.admin" class="badge accent">Admin</span>
                    <span v-if="user.origin === 'file'" class="badge" title="Defined in the connections file">
                        <Lock class="icon-xs" />File
                    </span>
                    <span v-if="user.passkeys > 0" class="badge success" :title="`${user.passkeys} passkeys`">
                        <Fingerprint class="icon-xs" />Passkey
                    </span>
                    <span v-if="user.totp" class="badge success" title="Authenticator app">
                        <Smartphone class="icon-xs" />2FA
                    </span>
                    <span
                        v-for="identity in user.identities"
                        :key="identity.provider"
                        class="badge"
                        :title="identity.email ?? ''"
                    >
                        <Link2 class="icon-xs" />{{ view.providers.find((item) => item.id === identity.provider)?.label
                            ?? identity.provider }}
                    </span>
                    <span
                        v-if="view.requireSecondFactor && ! user.totp && user.passkeys === 0
                            && user.identities.length === 0"
                        class="badge warning"
                    >
                        No second step
                    </span>
                </div>
                <div class="row-buttons">
                    <button
                        v-if="user.origin === 'app'"
                        class="btn ghost icon-only"
                        :title="`Edit ${user.name}`"
                        @click="userDialog = { user }"
                    >
                        <Pencil class="icon-sm" />
                    </button>
                    <button
                        v-if="user.totp || user.passkeys > 0"
                        class="btn ghost icon-only"
                        :title="`Reset the second step of ${user.name}`"
                        @click="resetSecondFactor(user)"
                    >
                        <ShieldOff class="icon-sm" />
                    </button>
                    <button
                        v-if="user.origin === 'app' && user.name !== view.me"
                        class="btn ghost icon-only danger"
                        :title="`Delete ${user.name}`"
                        @click="deleteUser(user)"
                    >
                        <Trash2 class="icon-sm" />
                    </button>
                </div>
            </li>
        </ul>
        <div v-if="view && ! first" class="card-foot">
            <label
                class="switch"
                :title="view.requireSecondFactorFixed ? 'Set in the connections file' : ''"
            >
                <input
                    type="checkbox"
                    :checked="view.requireSecondFactor"
                    :disabled="view.requireSecondFactorFixed"
                    @change="setRequired(($event.target as HTMLInputElement).checked)"
                >
                <span class="track" />
                <ShieldCheck class="icon-sm muted" />
                Require a passkey or an authenticator app
                <Lock v-if="view.requireSecondFactorFixed" class="icon-xs faint" />
            </label>
            <span class="muted small">
                Users without one set it up right after their password. Sign-in providers count as their own
                second step.
            </span>
        </div>
    </section>

    <section v-if="view && ! first" class="card">
        <div class="card-head">
            <KeyRound class="icon-sm muted" />
            <h3>Sign-in providers</h3>
            <span class="count faint">{{ view.providers.length }}</span>
            <span class="spacer" />
            <button class="btn small" @click="providerDialog = { provider: null }">
                <Plus class="icon-sm" />Add provider
            </button>
        </div>
        <div v-if="view.providers.length === 0" class="card-body">
            <p class="muted small intro">
                Let people sign in with Google, Microsoft, GitHub, GitLab, Keycloak or any OpenID Connect provider.
                Users are matched by their verified e-mail, or created on first sign-in for allowed domains.
            </p>
        </div>
        <ul v-else class="user-list">
            <li v-for="provider in view.providers" :key="provider.id" class="provider">
                <span class="avatar"><KeyRound class="icon-sm" /></span>
                <div class="text">
                    <div class="name-row">
                        <strong>{{ provider.label }}</strong>
                        <span class="mono faint small">{{ provider.id }}</span>
                    </div>
                    <span class="mono muted small address">{{ provider.issuer }}</span>
                    <span class="muted small">
                        Callback <span class="mono">{{ provider.callbackUrl }}</span>
                    </span>
                    <span v-if="provider.problem" class="error-text small">{{ provider.problem }}</span>
                </div>
                <div class="badges">
                    <span class="badge">{{ provider.type === 'github' ? 'GitHub' : 'OpenID Connect' }}</span>
                    <span
                        v-if="provider.allowedDomains.length > 0"
                        class="badge"
                        :title="provider.allowedDomains.join(', ')"
                    >
                        {{ provider.allowedDomains.length === 1 ? provider.allowedDomains[0]
                            : `${provider.allowedDomains.length} domains` }}
                    </span>
                    <span v-if="provider.createUsers" class="badge info">Creates users</span>
                    <span v-if="provider.origin === 'file'" class="badge" title="Defined in the connections file">
                        <Lock class="icon-xs" />File
                    </span>
                </div>
                <div class="row-buttons">
                    <template v-if="provider.origin === 'app'">
                        <button
                            class="btn ghost icon-only"
                            :title="`Edit ${provider.label}`"
                            @click="providerDialog = { provider }"
                        >
                            <Pencil class="icon-sm" />
                        </button>
                        <button
                            class="btn ghost icon-only danger"
                            :title="`Remove ${provider.label}`"
                            @click="deleteProvider(provider)"
                        >
                            <Trash2 class="icon-sm" />
                        </button>
                    </template>
                </div>
            </li>
        </ul>
    </section>

    <UserDialog
        v-if="userDialog"
        :user="userDialog.user"
        :first="first"
        :connections="connections"
        @close="userDialog = null"
        @saved="savedUser"
    />
    <ProviderDialog
        v-if="providerDialog && view"
        :provider="providerDialog.provider"
        :callback-base="view.callbackBase"
        @close="providerDialog = null"
        @saved="savedProvider"
    />
</template>

<style scoped>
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

.card-foot {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
}

.card-foot .switch {
    gap: 8px;
    font-weight: 600;
}

.small {
    font-size: 12.5px;
}

.intro {
    margin: 0;
    line-height: 1.5;
}

.icon-xs {
    width: 11px;
    height: 11px;
}

.empty-state.compact {
    padding: 28px 16px;
}

.user-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.user-list li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto 104px;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
}

.user-list li:first-child {
    border-top: 0;
}

.avatar {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-2);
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
    flex-shrink: 0;
}

.email,
.access,
.address,
.text > span {
    overflow: hidden;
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

.btn.danger:hover {
    color: var(--error-text);
}

@media (width <= 900px) {
    .user-list li {
        grid-template-columns: auto minmax(0, 1fr) auto;
        grid-template-areas:
            "avatar text buttons"
            ". badges badges";
        row-gap: 8px;
    }

    .avatar {
        grid-area: avatar;
    }

    .text {
        grid-area: text;
    }

    .badges {
        grid-area: badges;
        justify-content: flex-start;
    }

    .row-buttons {
        grid-area: buttons;
    }
}
</style>
