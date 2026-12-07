<script setup lang="ts">
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser'
import {
    CircleAlert,
    CircleCheck,
    Copy,
    Download,
    Fingerprint,
    KeyRound,
    Link2,
    Lock,
    LogOut,
    MonitorSmartphone,
    Plus,
    ShieldCheck,
    Smartphone,
    Trash2,
    UserRound,
} from 'lucide-vue-next'
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { get, post, remove, type AccountInfo } from '../api'
import { askConfirmation } from '../confirm'
import { dateTime } from '../format'
import { loadSession, signOut, state } from '../state'

type RegistrationOptions = Parameters<typeof startRegistration>[0]['optionsJSON']

const route = useRoute()
const router = useRouter()
const account = ref<AccountInfo | null>(null)
const loadError = ref<string | null>(null)
const notice = ref<string | null>(null)
const failure = ref<string | null>(typeof route.query.error === 'string' ? route.query.error : null)
const recoveryCodes = ref<string[] | null>(null)
const copied = ref(false)
const passkeys = browserSupportsWebAuthn() && /[a-z]/i.test(window.location.hostname.replace(/^\[.*\]$/, ''))
const enrolling = computed(() => account.value?.level === 'enroll')
const lowRecovery = typeof route.query.recoveryLeft === 'string' ? Number(route.query.recoveryLeft) : null

const password = reactive({
    current: '',
    next: '',
    repeat: '',
    busy: false,
    error: null as string | null,
    saved: false,
})

const totp = reactive({
    setup: null as {
        secret: string
        uri: string
        qr: string
    } | null,
    code: '',
    busy: false,
    error: null as string | null,
    action: null as 'disable' | 'recovery' | null,
})

const passkey = reactive({
    label: '',
    adding: false,
    busy: false,
    error: null as string | null,
})

const linked = typeof route.query.linked === 'string' ? route.query.linked : null

if (linked !== null) {
    notice.value = `${linked} is now connected; you can use it to sign in.`
}

const load = async () => {
    try {
        account.value = await get<AccountInfo>('/api/account')
        loadError.value = null
    } catch (error) {
        loadError.value = (error as Error).message
    }
}

const clearQuery = () => {
    if (Object.keys(route.query).length > 0) {
        void router.replace('/account')
    }
}

const done = async (message: string) => {
    notice.value = message
    failure.value = null
    await load()
    await loadSession()
}

const reauthenticate = async () => {
    await post('/api/logout')
    window.location.assign('/login?next=/account')
}

const savePassword = async () => {
    if (password.next !== password.repeat) {
        password.error = 'The new passwords do not match'

        return
    }

    password.busy = true
    password.error = null
    password.saved = false

    try {
        await post('/api/account/password', {
            current: password.current,
            password: password.next,
        })
        password.current = ''
        password.next = ''
        password.repeat = ''
        password.saved = true
        await load()
    } catch (error) {
        password.error = (error as Error).message
    } finally {
        password.busy = false
    }
}

const startTotp = async () => {
    totp.busy = true
    totp.error = null

    try {
        totp.setup = await post('/api/account/totp/start')
        totp.code = ''
    } catch (error) {
        failure.value = (error as Error).message
    } finally {
        totp.busy = false
    }
}

const confirmTotp = async () => {
    totp.busy = true
    totp.error = null

    try {
        const result = await post<{
            recoveryCodes: string[]
        }>('/api/account/totp/confirm', {
            code: totp.code,
        })
        totp.setup = null
        totp.code = ''
        recoveryCodes.value = result.recoveryCodes
        await done('The authenticator app is set up. Save the recovery codes below.')
    } catch (error) {
        totp.error = (error as Error).message
    } finally {
        totp.busy = false
    }
}

const runTotpAction = async () => {
    totp.busy = true
    totp.error = null

    try {
        if (totp.action === 'disable') {
            await post('/api/account/totp/disable', {
                code: totp.code,
            })
            totp.action = null
            totp.code = ''
            await done('The authenticator app was removed.')
        } else {
            const result = await post<{
                recoveryCodes: string[]
            }>('/api/account/recovery', {
                code: totp.code,
            })
            totp.action = null
            totp.code = ''
            recoveryCodes.value = result.recoveryCodes
            await done('New recovery codes are ready; the old ones no longer work.')
        }
    } catch (error) {
        totp.error = (error as Error).message
    } finally {
        totp.busy = false
    }
}

const addPasskey = async () => {
    passkey.busy = true
    passkey.error = null

    try {
        const { challengeId, options } = await post<{
            challengeId: string
            options: RegistrationOptions
        }>('/api/account/passkeys/options')
        const response = await startRegistration({
            optionsJSON: options,
        })
        await post('/api/account/passkeys', {
            challengeId,
            label: passkey.label,
            response,
        })
        passkey.adding = false
        passkey.label = ''
        await done('The passkey is saved. Next time you can sign in with it alone.')
    } catch (error) {
        passkey.error = (error as Error).name === 'NotAllowedError'
            ? 'The passkey prompt was closed or timed out'
            : (error as Error).name === 'InvalidStateError'
                ? 'This device already has a passkey for your user'
                : (error as Error).message
    } finally {
        passkey.busy = false
    }
}

const removePasskey = async (item: AccountInfo['passkeys'][number]) => {
    const answer = await askConfirmation({
        title: `Remove ${item.label}?`,
        message: 'You will no longer be able to sign in with this passkey. Remove it from the device or password '
            + 'manager too.',
        action: 'Remove',
        expected: null,
    })

    if (answer === null) {
        return
    }

    try {
        await remove(`/api/account/passkeys/${encodeURIComponent(item.id)}`)
        await done(`${item.label} was removed.`)
    } catch (error) {
        failure.value = (error as Error).message
    }
}

const disconnect = async (identity: AccountInfo['identities'][number]) => {
    const answer = await askConfirmation({
        title: `Disconnect ${identity.label}?`,
        message: `You will no longer be able to sign in with ${identity.email ?? 'this account'} at `
            + `${identity.label}.`,
        action: 'Disconnect',
        expected: null,
    })

    if (answer === null) {
        return
    }

    try {
        await remove(`/api/account/identities/${encodeURIComponent(identity.provider)}/`
            + encodeURIComponent(identity.subject))
        await done(`${identity.label} was disconnected.`)
    } catch (error) {
        failure.value = (error as Error).message
    }
}

const endOthers = async () => {
    try {
        await post('/api/account/sessions/end-others')
        notice.value = 'You were signed out everywhere else.'
    } catch (error) {
        failure.value = (error as Error).message
    }
}

const codesText = computed(() => (recoveryCodes.value ?? []).join('\n'))

const copyCodes = async () => {
    await navigator.clipboard.writeText(codesText.value)
    copied.value = true
    setTimeout(() => {
        copied.value = false
    }, 2000)
}

const downloadCodes = () => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([`Strata recovery codes for ${account.value?.name}\n\n`
        + `${codesText.value}\n\nEach code works once.\n`], {
        type: 'text/plain',
    }))
    link.download = 'strata-recovery-codes.txt'
    link.click()
    URL.revokeObjectURL(link.href)
}

const linkUrl = (id: string): string => `/api/sso/${encodeURIComponent(id)}/start?link=1`

const connectable = computed(() => (account.value?.providers ?? []).filter((provider) => ! (account.value?.identities
    ?? []).some((identity) => identity.provider === provider.id)))

onMounted(async () => {
    await load()
    clearQuery()
})
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div class="title-row">
                <span class="title-icon"><UserRound class="icon" /></span>
                <h1>Your account</h1>
            </div>
            <p v-if="account" class="muted">
                Signed in as <strong>{{ account.name }}</strong>
                <template v-if="account.email"> · {{ account.email }}</template>
                <span v-if="account.admin" class="badge accent">Administrator</span>
            </p>
        </div>

        <div v-if="loadError" class="callout error"><CircleAlert class="icon" />{{ loadError }}</div>

        <template v-else-if="account">
            <div v-if="enrolling" class="callout warning">
                <ShieldCheck class="icon" />
                <div>
                    <strong>Add a second sign-in step to continue.</strong>
                    Your administrator requires a passkey or an authenticator app for every user.
                </div>
            </div>
            <div v-if="lowRecovery !== null && account.totp" class="callout warning">
                <CircleAlert class="icon" />
                <div>
                    You signed in with a recovery code; {{ lowRecovery }} left. Create new ones below.
                </div>
            </div>
            <div v-if="notice" class="callout success"><CircleCheck class="icon" />{{ notice }}</div>
            <div v-if="failure" class="callout error"><CircleAlert class="icon" />{{ failure }}</div>
            <div v-if="! account.fresh" class="callout">
                <Lock class="icon" />
                <div class="grow">
                    To change how you sign in, confirm it’s you first. You signed in more than 15 minutes ago.
                </div>
                <button class="btn small" @click="reauthenticate">Sign in again</button>
            </div>

            <section v-if="recoveryCodes" class="card codes-card">
                <div class="card-head">
                    <KeyRound class="icon-sm muted" />
                    <h3>Recovery codes</h3>
                </div>
                <div class="card-body">
                    <p class="muted small intro">
                        Each code signs you in once if you lose your phone. Keep them in a password manager or
                        print them. They are not shown again.
                    </p>
                    <ol class="codes mono">
                        <li v-for="item in recoveryCodes" :key="item">{{ item }}</li>
                    </ol>
                    <div class="row-actions">
                        <button class="btn" @click="copyCodes">
                            <CircleCheck v-if="copied" class="icon-sm" />
                            <Copy v-else class="icon-sm" />
                            {{ copied ? 'Copied' : 'Copy' }}
                        </button>
                        <button class="btn" @click="downloadCodes"><Download class="icon-sm" />Download</button>
                        <span class="spacer" />
                        <button class="btn primary" @click="recoveryCodes = null">I saved them</button>
                    </div>
                </div>
            </section>

            <section class="card">
                <div class="card-head">
                    <Fingerprint class="icon-sm muted" />
                    <h3>Passkeys</h3>
                    <span class="count faint">{{ account.passkeys.length }}</span>
                    <span class="spacer" />
                    <button
                        v-if="passkeys && ! passkey.adding"
                        class="btn primary small"
                        :disabled="! account.fresh"
                        @click="passkey.adding = true"
                    >
                        <Plus class="icon-sm" />Add passkey
                    </button>
                </div>
                <div class="card-body">
                    <p class="muted small intro">
                        Sign in with Touch ID, Face ID, Windows Hello, a security key or a password manager such as
                        iCloud Keychain or 1Password. A passkey is both the password and the second step.
                    </p>
                    <div v-if="! passkeys" class="callout">
                        <CircleAlert class="icon" />
                        <div>
                            Passkeys need a host name. Open Strata at
                            <span class="mono">localhost</span> or its domain instead of an IP address.
                        </div>
                    </div>
                    <form v-if="passkey.adding" class="inline-form" @submit.prevent="addPasskey">
                        <label class="field grow">
                            <span class="label">Name</span>
                            <input
                                v-model="passkey.label"
                                class="input"
                                placeholder="MacBook, iPhone, YubiKey…"
                                maxlength="60"
                                autocomplete="off"
                            >
                        </label>
                        <button class="btn primary" :disabled="passkey.busy">
                            <span v-if="passkey.busy" class="spinner" />
                            <Fingerprint v-else class="icon-sm" />
                            Create passkey
                        </button>
                        <button type="button" class="btn ghost" @click="passkey.adding = false">Cancel</button>
                    </form>
                    <div v-if="passkey.error" class="callout error">
                        <CircleAlert class="icon" />{{ passkey.error }}
                    </div>
                </div>
                <ul v-if="account.passkeys.length > 0" class="item-list">
                    <li v-for="item in account.passkeys" :key="item.id">
                        <span class="item-icon"><Fingerprint class="icon-sm" /></span>
                        <div class="text">
                            <strong>{{ item.label }}</strong>
                            <span class="muted small">
                                Added {{ dateTime(item.createdAt) }}
                                · {{ item.lastUsedAt ? `last used ${dateTime(item.lastUsedAt)}` : 'not used yet' }}
                            </span>
                        </div>
                        <span v-if="! item.here" class="badge" title="Created at another address of Strata">
                            Other address
                        </span>
                        <button
                            class="btn ghost icon-only danger"
                            :title="`Remove ${item.label}`"
                            :disabled="! account.fresh"
                            @click="removePasskey(item)"
                        >
                            <Trash2 class="icon-sm" />
                        </button>
                    </li>
                </ul>
            </section>

            <section class="card">
                <div class="card-head">
                    <Smartphone class="icon-sm muted" />
                    <h3>Authenticator app</h3>
                    <span class="badge" :class="account.totp ? 'success' : ''">
                        {{ account.totp ? 'On' : 'Off' }}
                    </span>
                    <span class="spacer" />
                    <button
                        v-if="! account.totp && ! totp.setup"
                        class="btn small"
                        :class="{ primary: account.passkeys.length === 0 }"
                        :disabled="! account.fresh || totp.busy"
                        @click="startTotp"
                    >
                        Set up
                    </button>
                </div>
                <div class="card-body">
                    <p v-if="! totp.setup" class="muted small intro">
                        A 6-digit code from Google Authenticator, 1Password, Authy or similar, asked for after
                        your password.
                        <template v-if="account.totp">{{ account.recoveryLeft }} recovery codes left.</template>
                    </p>
                    <div v-if="totp.setup" class="totp-setup">
                        <img :src="totp.setup.qr" alt="QR code for the authenticator app" class="qr">
                        <form class="stack" @submit.prevent="confirmTotp">
                            <ol class="steps small">
                                <li>Scan the QR code with your authenticator app.</li>
                                <li>
                                    Or enter this key by hand:
                                    <span class="mono secret">{{ totp.setup.secret.match(/.{1,4}/g)?.join(' ') }}</span>
                                </li>
                                <li>Type the 6-digit code it shows.</li>
                            </ol>
                            <div class="inline-form">
                                <input
                                    v-model="totp.code"
                                    class="input mono code"
                                    inputmode="numeric"
                                    autocomplete="one-time-code"
                                    placeholder="123 456"
                                    maxlength="7"
                                    aria-label="Code from the authenticator app"
                                    required
                                >
                                <button class="btn primary" :disabled="totp.busy || totp.code.trim() === ''">
                                    <span v-if="totp.busy" class="spinner" />
                                    Turn on
                                </button>
                                <button type="button" class="btn ghost" @click="totp.setup = null">Cancel</button>
                            </div>
                            <div v-if="totp.error" class="callout error">
                                <CircleAlert class="icon" />{{ totp.error }}
                            </div>
                        </form>
                    </div>
                    <template v-else-if="account.totp">
                        <form v-if="totp.action" class="stack" @submit.prevent="runTotpAction">
                            <span class="small">
                                {{ totp.action === 'disable'
                                    ? 'Enter a code from the app or a recovery code to turn it off.'
                                    : 'Enter a code from the app to create new recovery codes.' }}
                            </span>
                            <div class="inline-form">
                                <input
                                    v-model="totp.code"
                                    class="input mono code"
                                    autocomplete="one-time-code"
                                    placeholder="123 456"
                                    aria-label="Code"
                                    required
                                >
                                <button
                                    class="btn"
                                    :class="totp.action === 'disable' ? 'danger-solid' : 'primary'"
                                    :disabled="totp.busy || totp.code.trim() === ''"
                                >
                                    <span v-if="totp.busy" class="spinner" />
                                    {{ totp.action === 'disable' ? 'Turn off' : 'Create codes' }}
                                </button>
                                <button type="button" class="btn ghost" @click="totp.action = null">Cancel</button>
                            </div>
                            <div v-if="totp.error" class="callout error">
                                <CircleAlert class="icon" />{{ totp.error }}
                            </div>
                        </form>
                        <div v-else class="row-actions">
                            <button class="btn" :disabled="! account.fresh" @click="totp.action = 'recovery'">
                                <KeyRound class="icon-sm" />New recovery codes
                            </button>
                            <button
                                class="btn ghost danger"
                                :disabled="! account.fresh"
                                @click="totp.action = 'disable'"
                            >
                                Turn off
                            </button>
                        </div>
                    </template>
                </div>
            </section>

            <section v-if="account.providers.length > 0 || account.identities.length > 0" class="card">
                <div class="card-head">
                    <Link2 class="icon-sm muted" />
                    <h3>Connected sign-ins</h3>
                </div>
                <ul v-if="account.identities.length > 0" class="item-list">
                    <li v-for="identity in account.identities" :key="`${identity.provider}/${identity.subject}`">
                        <span class="item-icon"><Link2 class="icon-sm" /></span>
                        <div class="text">
                            <strong>{{ identity.label }}</strong>
                            <span class="muted small">
                                {{ identity.email ?? identity.subject }} · connected {{ dateTime(identity.createdAt) }}
                            </span>
                        </div>
                        <button
                            class="btn ghost small"
                            :disabled="! account.fresh"
                            @click="disconnect(identity)"
                        >
                            Disconnect
                        </button>
                    </li>
                </ul>
                <div v-if="connectable.length > 0" class="card-body">
                    <div class="row-actions">
                        <a
                            v-for="provider in connectable"
                            :key="provider.id"
                            class="btn"
                            :class="{ disabled: ! account.fresh }"
                            :href="account.fresh ? linkUrl(provider.id) : undefined"
                        >
                            <Link2 class="icon-sm" />Connect {{ provider.label }}
                        </a>
                    </div>
                </div>
            </section>

            <section v-if="account.origin === 'app' || account.hasPassword" class="card">
                <div class="card-head">
                    <KeyRound class="icon-sm muted" />
                    <h3>Password</h3>
                    <span v-if="account.origin === 'file'" class="badge"><Lock class="icon-xs" />Connections file</span>
                </div>
                <div v-if="account.origin === 'file'" class="card-body">
                    <p class="muted small intro">
                        Your user is defined in the connections file; change the password there.
                    </p>
                </div>
                <form v-else class="card-body" @submit.prevent="savePassword">
                    <input :value="account.name" autocomplete="username" class="visually-hidden" tabindex="-1" readonly>
                    <div class="password-grid">
                        <label v-if="account.hasPassword" class="field">
                            <span class="label">Current password</span>
                            <input
                                v-model="password.current"
                                class="input"
                                type="password"
                                autocomplete="current-password"
                                required
                            >
                        </label>
                        <label class="field">
                            <span class="label">New password</span>
                            <input
                                v-model="password.next"
                                class="input"
                                type="password"
                                autocomplete="new-password"
                                minlength="10"
                                required
                            >
                        </label>
                        <label class="field">
                            <span class="label">Repeat it</span>
                            <input
                                v-model="password.repeat"
                                class="input"
                                type="password"
                                autocomplete="new-password"
                                minlength="10"
                                required
                            >
                        </label>
                    </div>
                    <div class="row-actions">
                        <span class="muted small">
                            At least 10 characters. Your other devices are signed out.
                        </span>
                        <span class="spacer" />
                        <span v-if="password.saved" class="saved small"><CircleCheck class="icon-sm" />Changed</span>
                        <button
                            class="btn primary"
                            :disabled="password.busy || (! account.hasPassword && ! account.fresh)"
                        >
                            <span v-if="password.busy" class="spinner" />
                            {{ account.hasPassword ? 'Change password' : 'Set password' }}
                        </button>
                    </div>
                    <div v-if="password.error" class="callout error">
                        <CircleAlert class="icon" />{{ password.error }}
                    </div>
                </form>
            </section>

            <section class="card">
                <div class="card-head">
                    <MonitorSmartphone class="icon-sm muted" />
                    <h3>Sessions</h3>
                </div>
                <div class="card-body">
                    <div class="row-actions">
                        <span class="muted small">Signed in somewhere you no longer use?</span>
                        <span class="spacer" />
                        <button class="btn" @click="endOthers">Sign out other devices</button>
                        <button class="btn ghost" @click="signOut"><LogOut class="icon-sm" />Sign out</button>
                    </div>
                </div>
            </section>
        </template>

        <div v-else-if="state.session?.authRequired === false" class="empty-state">
            <span class="empty-icon"><UserRound class="icon" /></span>
            <h3>Strata has no users yet</h3>
            <p>Add the first administrator in Settings to turn on signing in.</p>
            <RouterLink to="/settings" class="btn">Open settings</RouterLink>
        </div>
    </div>
</template>

<style scoped>
.page {
    display: flex;
    flex-direction: column;
    gap: 18px;
    max-width: 780px;
}

.page-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.page-head p {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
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

.intro {
    margin: 0;
    line-height: 1.5;
}

.small {
    font-size: 12.5px;
}

.icon-xs {
    width: 11px;
    height: 11px;
}

.grow {
    flex: 1;
    min-width: 0;
}

.stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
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

.inline-form {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 8px;
}

.code {
    width: 140px;
    letter-spacing: 0.06em;
}

.row-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

a.btn {
    color: var(--text);
    text-decoration: none;
}

a.btn.disabled {
    opacity: 0.5;
    pointer-events: none;
}

.saved {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--success-text);
}

.callout .grow {
    align-self: center;
}

.item-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.item-list li {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
}

.item-icon {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--text-2);
    flex-shrink: 0;
}

.text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.text strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.text span {
    overflow-wrap: anywhere;
}

.totp-setup {
    display: flex;
    align-items: flex-start;
    gap: 20px;
}

.qr {
    width: 168px;
    height: 168px;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: #fff;
    flex-shrink: 0;
}

.steps {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding-left: 18px;
    line-height: 1.5;
}

.secret {
    display: inline-block;
    padding: 1px 6px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    word-break: break-all;
    user-select: all;
}

.codes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 24px;
    margin: 0;
    padding: 14px 18px 14px 36px;
    border: 1px dashed var(--border-strong, var(--border));
    border-radius: var(--radius);
    background: var(--surface-2);
    font-size: 14px;
}

.codes-card {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
}

.password-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 12px 16px;
}

.visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
}

.btn.danger:hover {
    color: var(--error-text);
}

.btn.danger-solid {
    border-color: var(--error);
    background: var(--error);
    color: #fff;
}

@media (width <= 560px) {
    .totp-setup {
        flex-direction: column;
        align-items: center;
    }

    .codes {
        grid-template-columns: 1fr;
    }

    .row-actions .spacer {
        display: none;
    }

    .row-actions > span:first-child {
        flex-basis: 100%;
    }
}
</style>
