<script setup lang="ts">
import {
    CircleAlert,
    CircleCheck,
    Copy,
    Dices,
    KeyRound,
    Search,
    ShieldCheck,
    Trash2,
    UserPlus,
    Users,
    X,
} from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { get, post, type DatabaseUser, type GrantLevel } from '../api'
import { askConfirmation } from '../confirm'
import { count } from '../format'
import { engineOf, loadDatabases, state } from '../state'

const props = defineProps<{
    connection: string
    writable: boolean
}>()

const emit = defineEmits<{
    refreshed: [at: Date]
}>()

type Editing = {
    key: string
    kind: 'access' | 'password'
}

const users = ref<DatabaseUser[] | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const shownPassword = ref<string | null>(null)
const filter = ref('')
const creating = ref(false)
const busy = ref(false)
const editing = ref<Editing | null>(null)
const expanded = ref<Set<string>>(new Set())
const form = ref({
    name: '',
    host: '%',
    password: '',
    database: '',
    level: 'write' as GrantLevel | 'none',
})

const root = computed(() => `/api/c/${encodeURIComponent(props.connection)}/server/users`)
const mariadb = computed(() => engineOf(props.connection) === 'mariadb')
const databases = computed(() => (state.databases[props.connection] ?? []).filter((item) => ! item.system)
    .map((item) => item.name))

const levels: Array<{
    value: GrantLevel | 'none'
    label: string
}> = [
    {
        value: 'read',
        label: 'Read',
    },
    {
        value: 'write',
        label: 'Read & write',
    },
    {
        value: 'full',
        label: 'Full',
    },
]

const levelLabels: Record<string, string> = {
    read: 'read',
    write: 'read & write',
    full: 'full',
    owner: 'owner',
    custom: 'custom',
}

const levelTones: Record<string, string> = {
    read: 'info',
    write: 'success',
    full: 'warning',
    owner: 'accent',
    custom: '',
}

const keyOf = (user: DatabaseUser): string => `${user.name}@${user.host ?? ''}`

const labelOf = (user: DatabaseUser): string => user.host === null ? user.name : `${user.name}@${user.host}`

const shown = computed(() => {
    const needle = filter.value.trim().toLowerCase()

    return (users.value ?? []).filter((user) => needle === '' || `${labelOf(user)} ${user.databases
        .map((item) => item.database).join(' ')}`.toLowerCase().includes(needle))
})

const generate = (): string => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
    const values = crypto.getRandomValues(new Uint32Array(20))

    return [...values].map((value) => alphabet[value % alphabet.length]).join('')
}

const regenerate = () => {
    form.value.password = generate()
}

const load = async () => {
    try {
        users.value = await get<DatabaseUser[]>(root.value)
        error.value = null
        emit('refreshed', new Date())
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const run = async (payload: Record<string, unknown>, title: string, done: string, password: string | null = null) => {
    busy.value = true
    error.value = null
    notice.value = null
    shownPassword.value = null

    try {
        const plan = await post<{
            sql: string
        }>(root.value, {
            ...payload,
            preview: true,
        })

        const dropping = payload.action === 'drop'
        const answer = await askConfirmation({
            title,
            message: dropping
                ? `The account is deleted and every application that logs in as ${String(payload.name)} stops working.`
                : 'Strata runs these statements. A password is sent only as a hash.',
            code: plan.sql,
            action: dropping ? 'Delete user' : 'Run',
            expected: dropping ? String(payload.name) : null,
        })

        if (answer === null) {
            return false
        }

        await post(root.value, {
            ...payload,
            ...dropping ? {
                confirmText: answer,
            } : {
                confirmed: true,
            },
        })

        notice.value = done
        shownPassword.value = password
        editing.value = null
        await load()

        return true
    } catch (failure) {
        error.value = (failure as Error).message

        return false
    } finally {
        busy.value = false
    }
}

const create = async () => {
    const value = form.value
    const created = await run({
        action: 'create',
        name: value.name.trim(),
        host: mariadb.value ? value.host.trim() : null,
        password: value.password,
        database: value.database === '' || value.level === 'none' ? null : value.database,
        level: value.level === 'none' ? null : value.level,
    }, `Create ${value.name.trim()}?`, `Created ${value.name.trim()}. Copy the password now, Strata does not keep it.`,
    value.password)

    if (created) {
        creating.value = false
    }
}

const startCreate = () => {
    form.value = {
        name: '',
        host: '%',
        password: generate(),
        database: databases.value[0] ?? '',
        level: 'write',
    }
    creating.value = true
}

const startEdit = (user: DatabaseUser, kind: Editing['kind']) => {
    form.value = {
        ...form.value,
        password: generate(),
        database: user.databases.find((item) => item.database !== '*')?.database ?? databases.value[0] ?? '',
        level: 'write',
    }
    editing.value = {
        key: keyOf(user),
        kind,
    }
}

const isEditing = (user: DatabaseUser, kind: Editing['kind']): boolean => editing.value?.key === keyOf(user)
    && editing.value.kind === kind

const saveAccess = (user: DatabaseUser) => run({
    action: 'grant',
    name: user.name,
    host: user.host,
    database: form.value.database,
    level: form.value.level,
}, `Change the access of ${labelOf(user)}?`, `Access of ${labelOf(user)} to ${form.value.database} changed.`)

const savePassword = (user: DatabaseUser) => run({
    action: 'password',
    name: user.name,
    host: user.host,
    password: form.value.password,
}, `Change the password of ${labelOf(user)}?`, `Password of ${labelOf(user)} changed. Copy it now, Strata does `
    + 'not keep it.', form.value.password)

const drop = (user: DatabaseUser) => run({
    action: 'drop',
    name: user.name,
    host: user.host,
}, `Delete ${labelOf(user)}?`, `Deleted ${labelOf(user)}.`)

const copyPassword = async () => {
    if (shownPassword.value !== null) {
        await navigator.clipboard.writeText(shownPassword.value)
    }
}

const toggle = (key: string) => {
    const next = new Set(expanded.value)

    if (! next.delete(key)) {
        next.add(key)
    }

    expanded.value = next
}

watch(() => props.connection, () => {
    users.value = null
    creating.value = false
    editing.value = null
    void load()
})

onMounted(async () => {
    if (state.databases[props.connection] === undefined) {
        void loadDatabases(props.connection)
    }

    await load()
})

defineExpose({
    load,
})
</script>

<template>
    <div class="users">
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <div v-if="notice" class="callout success">
            <CircleCheck class="icon" />
            <div class="notice">
                <span>{{ notice }}</span>
                <span v-if="shownPassword" class="password-row">
                    <code class="inline-code mono">{{ shownPassword }}</code>
                    <button class="btn ghost small" @click="copyPassword"><Copy class="icon-sm" />Copy</button>
                </span>
            </div>
            <button class="btn ghost icon-only" title="Dismiss" @click="notice = null; shownPassword = null">
                <X class="icon-sm" />
            </button>
        </div>

        <div class="card bar">
            <label class="search-field">
                <Search class="icon-sm icon" />
                <input v-model="filter" class="input" placeholder="User or database">
            </label>
            <span class="spacer" />
            <span v-if="users" class="faint small">
                {{ count(users.length) }} {{ users.length === 1 ? 'user' : 'users' }}
            </span>
            <button v-if="writable && ! creating" class="btn primary" @click="startCreate">
                <UserPlus class="icon-sm" />New user
            </button>
        </div>

        <form v-if="creating" class="card card-body new-user" @submit.prevent="create">
            <div class="form-head">
                <h3>New user</h3>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Cancel" @click="creating = false">
                    <X class="icon-sm" />
                </button>
            </div>
            <div class="fields" :class="{ 'with-host': mariadb }">
                <label class="field">
                    <span class="label">Name</span>
                    <input
                        v-model="form.name"
                        class="input mono"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="app"
                    >
                </label>
                <label v-if="mariadb" class="field">
                    <span class="label">Host</span>
                    <input v-model="form.host" class="input mono" autocomplete="off" spellcheck="false">
                </label>
                <label class="field">
                    <span class="label">Password</span>
                    <span class="with-button">
                        <input
                            v-model="form.password"
                            class="input mono"
                            autocomplete="new-password"
                            spellcheck="false"
                        >
                        <button type="button" class="btn" title="Generate a new password" @click="regenerate">
                            <Dices class="icon-sm" />
                        </button>
                    </span>
                </label>
            </div>
            <div class="fields access">
                <label class="field">
                    <span class="label">Access to</span>
                    <span class="select">
                        <select v-model="form.database">
                            <option value="">No database yet</option>
                            <option v-for="name in databases" :key="name" :value="name">{{ name }}</option>
                        </select>
                    </span>
                </label>
                <div class="field">
                    <span class="label">Rights</span>
                    <div class="segmented">
                        <button
                            v-for="item in levels"
                            :key="item.value"
                            type="button"
                            :class="{ active: form.level === item.value }"
                            :disabled="form.database === ''"
                            @click="form.level = item.value"
                        >
                            {{ item.label }}
                        </button>
                    </div>
                </div>
            </div>
            <p class="faint small">
                {{ mariadb
                    ? 'Host % lets the user connect from anywhere; localhost only from the database server itself.'
                    : 'The role can log in. Rights cover every schema of the database, including tables created '
                        + 'later.' }}
            </p>
            <div class="actions">
                <button type="button" class="btn" @click="creating = false">Cancel</button>
                <button
                    type="submit"
                    class="btn primary"
                    :disabled="busy || form.name.trim() === '' || form.password === ''"
                >
                    Review SQL
                </button>
            </div>
        </form>

        <div v-if="users === null && ! error" class="card card-body skeletons">
            <div v-for="index in 4" :key="index" class="skeleton line" />
        </div>
        <div v-else-if="shown.length === 0 && users !== null" class="card empty-state">
            <span class="empty-icon"><Users class="icon" /></span>
            <h3>No users</h3>
            <p v-if="filter.trim() !== ''">No user matches the filter.</p>
            <p v-else>This server has no users besides its system accounts.</p>
        </div>
        <ul v-else class="list">
            <li v-for="user in shown" :key="keyOf(user)" class="card user">
                <div class="head">
                    <span class="who">
                        <strong class="mono">{{ user.name }}</strong>
                        <span v-if="user.host !== null" class="faint mono">@{{ user.host }}</span>
                    </span>
                    <span v-if="user.own" class="badge accent">Strata connects as this user</span>
                    <span v-if="user.superuser" class="badge warning"><ShieldCheck class="icon-xs" />superuser</span>
                    <span v-if="! user.login" class="badge">no login</span>
                    <span v-for="attribute in user.attributes" :key="attribute" class="badge">{{ attribute }}</span>
                    <span class="spacer" />
                    <span v-if="writable && ! user.own" class="actions">
                        <button class="btn ghost small" @click="startEdit(user, 'access')">
                            <ShieldCheck class="icon-sm" />Access
                        </button>
                        <button class="btn ghost small" @click="startEdit(user, 'password')">
                            <KeyRound class="icon-sm" />Password
                        </button>
                        <button class="btn ghost small danger" :disabled="busy" @click="drop(user)">
                            <Trash2 class="icon-sm" />Delete
                        </button>
                    </span>
                </div>
                <div class="grants">
                    <span v-if="user.databases.length === 0" class="faint small">No database rights</span>
                    <span
                        v-for="item in user.databases"
                        :key="item.database"
                        class="grant"
                        :title="item.privileges.join(', ')"
                    >
                        <span class="mono">{{ item.database === '*' ? 'all databases' : item.database }}</span>
                        <span class="badge" :class="levelTones[item.level]">{{ levelLabels[item.level] }}</span>
                    </span>
                    <button v-if="user.grants.length > 0" class="link small" @click="toggle(keyOf(user))">
                        {{ expanded.has(keyOf(user)) ? 'Hide grants' : 'Show grants' }}
                    </button>
                </div>
                <pre v-if="expanded.has(keyOf(user))" class="code-block">{{ user.grants.join(';\n') }};</pre>
                <form v-if="isEditing(user, 'access')" class="edit" @submit.prevent="saveAccess(user)">
                    <span class="select">
                        <select v-model="form.database" aria-label="Database">
                            <option v-for="name in databases" :key="name" :value="name">{{ name }}</option>
                        </select>
                    </span>
                    <div class="segmented">
                        <button
                            v-for="item in [...levels, { value: 'none' as const, label: 'No access' }]"
                            :key="item.value"
                            type="button"
                            :class="{ active: form.level === item.value }"
                            @click="form.level = item.value"
                        >
                            {{ item.label }}
                        </button>
                    </div>
                    <span class="spacer" />
                    <button type="button" class="btn ghost" @click="editing = null">Cancel</button>
                    <button type="submit" class="btn primary" :disabled="busy || form.database === ''">
                        Review SQL
                    </button>
                </form>
                <form v-if="isEditing(user, 'password')" class="edit" @submit.prevent="savePassword(user)">
                    <span class="with-button password">
                        <input
                            v-model="form.password"
                            class="input mono"
                            aria-label="New password"
                            autocomplete="new-password"
                            spellcheck="false"
                        >
                        <button type="button" class="btn" title="Generate a new password" @click="regenerate">
                            <Dices class="icon-sm" />
                        </button>
                    </span>
                    <span class="spacer" />
                    <button type="button" class="btn ghost" @click="editing = null">Cancel</button>
                    <button type="submit" class="btn primary" :disabled="busy || form.password === ''">
                        Review SQL
                    </button>
                </form>
            </li>
        </ul>
    </div>
</template>

<style scoped>
.users {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    padding: 10px 12px;
}

.bar .search-field {
    flex: 1 1 220px;
    max-width: 360px;
}

.notice {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.password-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.password-row code {
    overflow-wrap: anywhere;
}

.new-user {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.form-head {
    display: flex;
    align-items: center;
}

.form-head h3 {
    font-size: 15px;
    font-weight: 650;
}

.fields {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
}

.fields.with-host {
    grid-template-columns: minmax(0, 1fr) minmax(0, 0.7fr) minmax(0, 1.3fr);
}

.fields.access {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.field .select select {
    width: 100%;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.with-button {
    display: flex;
    gap: 6px;
}

.with-button .input {
    flex: 1;
    min-width: 0;
}

.actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
}

.list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.user {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
}

.head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-width: 0;
}

.who {
    min-width: 0;
    overflow-wrap: anywhere;
}

.badge .icon-xs {
    width: 12px;
    height: 12px;
    margin-right: 3px;
}

.grants {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 14px;
}

.grant {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
}

.link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-size: 12.5px;
    cursor: pointer;
}

.link:hover {
    text-decoration: underline;
}

.code-block {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

.edit {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
}

.edit .password {
    flex: 1 1 260px;
    max-width: 420px;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.skeleton.line {
    height: 18px;
}

@media (width <= 720px) {
    .fields,
    .fields.with-host,
    .fields.access {
        grid-template-columns: minmax(0, 1fr);
    }

    .fields.access .segmented {
        align-self: flex-start;
    }
}
</style>
