<script setup lang="ts">
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser'
import { Fingerprint, KeyRound, Layers, LogIn, ShieldCheck } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { post, type SignInResult } from '../api'
import { state } from '../state'

type PasskeyOptions = Parameters<typeof startAuthentication>[0]['optionsJSON']

const route = useRoute()
const name = ref('')
const password = ref('')
const setupCode = ref('')
const code = ref('')
const busy = ref<'password' | 'code' | 'passkey' | null>(null)
const error = ref<string | null>(typeof route.query.error === 'string' ? route.query.error : null)
const second = ref<NonNullable<SignInResult['secondFactor']> | null>(null)
const useRecovery = ref(false)
const setupInput = ref<HTMLInputElement | null>(null)
const nameInput = ref<HTMLInputElement | null>(null)
const codeInput = ref<HTMLInputElement | null>(null)
const passkeys = browserSupportsWebAuthn() && /[a-z]/i.test(window.location.hostname.replace(/^\[.*\]$/, ''))
const setup = computed(() => state.session?.setupRequired === true)
const providers = computed(() => state.session?.providers ?? [])
const production = computed(() => state.session?.environment === 'production')

const target = (): string => {
    const next = typeof route.query.next === 'string' ? route.query.next : '/'

    return next.startsWith('/') && ! next.startsWith('//') && ! next.startsWith('/login') ? next : '/'
}

const finish = (result: SignInResult) => {
    if (result.recoveryLeft !== null && result.recoveryLeft !== undefined && result.recoveryLeft <= 3) {
        window.location.assign(`/account?recoveryLeft=${result.recoveryLeft}`)

        return
    }

    window.location.assign(result.level === 'enroll' ? '/account' : target())
}

const submitPassword = async () => {
    if (busy.value !== null) {
        return
    }

    busy.value = 'password'
    error.value = null

    try {
        const result = setup.value
            ? await post<SignInResult>('/api/setup', {
                code: setupCode.value.trim(),
                name: name.value.trim(),
                password: password.value,
            })
            : await post<SignInResult>('/api/login', {
                name: name.value.trim(),
                password: password.value,
            })

        if (result.secondFactor !== undefined) {
            second.value = result.secondFactor
            useRecovery.value = false
            busy.value = null

            if (result.secondFactor.totp) {
                await nextTick()
                codeInput.value?.focus()
            }

            return
        }

        finish(result)
    } catch (failure) {
        error.value = (failure as Error).message
        password.value = ''
        busy.value = null
    }
}

const submitCode = async () => {
    if (busy.value !== null || second.value === null) {
        return
    }

    busy.value = 'code'
    error.value = null

    try {
        finish(await post<SignInResult>('/api/login/second-factor', {
            token: second.value.token,
            code: code.value,
        }))
    } catch (failure) {
        error.value = (failure as Error).message
        code.value = ''
        busy.value = null
        codeInput.value?.focus()
    }
}

const signInWithPasskey = async () => {
    if (busy.value !== null) {
        return
    }

    busy.value = 'passkey'
    error.value = null

    try {
        const token = second.value?.token
        const { challengeId, options } = await post<{
            challengeId: string
            options: PasskeyOptions
        }>('/api/login/passkey/options', token === undefined ? {} : {
            token,
        })
        const response = await startAuthentication({
            optionsJSON: options,
        })
        finish(await post<SignInResult>('/api/login/passkey', {
            challengeId,
            token,
            response,
        }))
    } catch (failure) {
        const message = (failure as Error).message
        error.value = (failure as Error).name === 'NotAllowedError'
            ? 'The passkey prompt was closed or timed out'
            : message
        busy.value = null
    }
}

const back = () => {
    second.value = null
    code.value = ''
    password.value = ''
    error.value = null
}

onMounted(() => {
    if (state.session !== null && ! setup.value && error.value === null
        && (! state.session.authRequired || state.session.user !== null)) {
        window.location.assign(target())

        return
    }

    (setup.value ? setupInput : nameInput).value?.focus()
})
</script>

<template>
    <div class="login">
        <div class="card panel">
            <div class="head">
                <span class="logo"><Layers class="icon" /></span>
                <div>
                    <h1>{{ setup ? 'Set up Strata' : 'Sign in to Strata' }}</h1>
                    <p class="muted">
                        <span class="badge" :class="production ? 'error' : ''">
                            {{ production ? 'Production' : 'Local' }}
                        </span>
                        {{ production ? 'Changes here affect live data' : 'Development databases' }}
                    </p>
                </div>
            </div>

            <form v-if="second" class="stack" @submit.prevent="submitCode">
                <div class="step-intro">
                    <span class="step-icon"><ShieldCheck class="icon" /></span>
                    <div>
                        <strong>Confirm it’s you</strong>
                        <p class="muted small">
                            {{ useRecovery
                                ? 'Enter one of the recovery codes you saved.'
                                : second.passkey && passkeys
                                    ? second.totp
                                        ? 'Use your passkey or the 6-digit code from your authenticator app.'
                                        : 'Use your passkey to finish signing in.'
                                    : 'Enter the 6-digit code from your authenticator app.' }}
                        </p>
                    </div>
                </div>
                <button
                    v-if="second.passkey && passkeys"
                    type="button"
                    class="btn primary submit"
                    :disabled="busy !== null"
                    @click="signInWithPasskey"
                >
                    <span v-if="busy === 'passkey'" class="spinner" />
                    <Fingerprint v-else class="icon-sm" />
                    Use passkey
                </button>
                <div v-if="second.passkey && ! passkeys && ! second.totp" class="callout error">
                    Passkeys need a host name. Open Strata at localhost or its domain instead of an IP address.
                </div>
                <template v-if="second.totp">
                    <label class="field">
                        <span class="label">{{ useRecovery ? 'Recovery code' : 'Code' }}</span>
                        <input
                            ref="codeInput"
                            v-model="code"
                            class="input mono code"
                            :inputmode="useRecovery ? 'text' : 'numeric'"
                            :autocomplete="useRecovery ? 'off' : 'one-time-code'"
                            :placeholder="useRecovery ? 'xxxxx-xxxxx' : '123 456'"
                            :maxlength="useRecovery ? 12 : 7"
                            autocapitalize="off"
                            spellcheck="false"
                            required
                        >
                    </label>
                    <button
                        class="btn submit"
                        :class="second.passkey && passkeys ? '' : 'primary'"
                        :disabled="busy !== null || code.trim() === ''"
                    >
                        <span v-if="busy === 'code'" class="spinner" />
                        <KeyRound v-else class="icon-sm" />
                        Continue
                    </button>
                </template>
                <div v-if="error" class="callout error">{{ error }}</div>
                <div class="links">
                    <button type="button" class="link" @click="back">Back</button>
                    <button
                        v-if="second.totp"
                        type="button"
                        class="link"
                        @click="useRecovery = ! useRecovery; code = ''"
                    >
                        {{ useRecovery ? 'Use the authenticator app' : 'Use a recovery code' }}
                    </button>
                </div>
            </form>

            <form v-else class="stack" @submit.prevent="submitPassword">
                <p v-if="setup" class="muted small intro">
                    Strata has no users yet. Create the first administrator with the setup code printed in the
                    log of the Strata container.
                </p>
                <label v-if="setup" class="field">
                    <span class="label">Setup code</span>
                    <input
                        ref="setupInput"
                        v-model="setupCode"
                        class="input mono"
                        placeholder="XXXXX-XXXXX"
                        autocomplete="off"
                        autocapitalize="characters"
                        spellcheck="false"
                        required
                    >
                </label>
                <label class="field">
                    <span class="label">Name</span>
                    <input
                        ref="nameInput"
                        v-model="name"
                        class="input"
                        autocomplete="username"
                        autocapitalize="off"
                        spellcheck="false"
                        required
                    >
                </label>
                <label class="field">
                    <span class="label">Password</span>
                    <input
                        v-model="password"
                        class="input"
                        type="password"
                        :autocomplete="setup ? 'new-password' : 'current-password'"
                        :minlength="setup ? 10 : undefined"
                        required
                    >
                    <span v-if="setup" class="hint muted">At least 10 characters.</span>
                </label>
                <div v-if="error" class="callout error">{{ error }}</div>
                <button
                    class="btn primary submit"
                    :disabled="busy !== null || name.trim() === '' || password === ''
                        || (setup && setupCode.trim() === '')"
                >
                    <span v-if="busy === 'password'" class="spinner" />
                    <LogIn v-else class="icon-sm" />
                    {{ setup ? 'Create administrator' : 'Sign in' }}
                </button>

                <template v-if="! setup && (passkeys || providers.length > 0)">
                    <div class="divider"><span>or</span></div>
                    <button
                        v-if="passkeys"
                        type="button"
                        class="btn submit"
                        :disabled="busy !== null"
                        @click="signInWithPasskey"
                    >
                        <span v-if="busy === 'passkey'" class="spinner" />
                        <Fingerprint v-else class="icon-sm" />
                        Sign in with a passkey
                    </button>
                    <a
                        v-for="provider in providers"
                        :key="provider.id"
                        class="btn submit"
                        :href="`/api/sso/${encodeURIComponent(provider.id)}/start?next=${encodeURIComponent(target())}`"
                    >
                        <svg v-if="provider.type === 'github'" class="icon-sm" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                fill="currentColor"
                                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82
                                -.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53
                                .63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64
                                -.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82
                                .64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08
                                2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01
                                1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
                            />
                        </svg>
                        <KeyRound v-else class="icon-sm" />
                        Continue with {{ provider.label }}
                    </a>
                </template>
            </form>
        </div>
    </div>
</template>

<style scoped>
.login {
    display: grid;
    place-items: center;
    min-height: 100vh;
    padding: 24px 16px;
    background: var(--bg);
}

.panel {
    display: flex;
    flex-direction: column;
    gap: 18px;
    width: min(400px, 100%);
    padding: 28px;
    box-shadow: var(--shadow-lg);
}

.head {
    display: flex;
    align-items: center;
    gap: 14px;
}

.logo {
    display: grid;
    place-items: center;
    width: 42px;
    height: 42px;
    border-radius: 12px;
    background: linear-gradient(135deg, #6e6ef7, #4a3fd1);
    color: #fff;
    box-shadow: 0 2px 6px rgb(91 91 214 / 0.35);
    flex-shrink: 0;
}

h1 {
    font-size: 18px;
    font-weight: 650;
}

.head p {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 0 0;
    font-size: 12.5px;
}

.stack {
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

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.label {
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 600;
}

.hint {
    font-size: 12px;
}

.code {
    font-size: 16px;
    letter-spacing: 0.08em;
}

.submit {
    justify-content: center;
    height: 38px;
}

a.submit {
    color: var(--text);
    text-decoration: none;
}

.divider {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--faint);
    font-size: 12px;
}

.divider::before,
.divider::after {
    flex: 1;
    height: 1px;
    background: var(--border);
    content: "";
}

.step-intro {
    display: flex;
    align-items: flex-start;
    gap: 12px;
}

.step-intro p {
    margin: 2px 0 0;
    line-height: 1.45;
}

.step-icon {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex-shrink: 0;
}

.links {
    display: flex;
    justify-content: space-between;
    gap: 12px;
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
</style>
