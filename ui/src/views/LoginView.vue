<script setup lang="ts">
import { Layers, LogIn } from 'lucide-vue-next'
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { post, type SessionInfo } from '../api'
import { state } from '../state'

const route = useRoute()
const name = ref('')
const password = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const nameInput = ref<HTMLInputElement | null>(null)

const target = (): string => {
    const next = typeof route.query.next === 'string' ? route.query.next : '/'

    return next.startsWith('/') && ! next.startsWith('//') && ! next.startsWith('/login') ? next : '/'
}

const submit = async () => {
    if (busy.value) {
        return
    }

    busy.value = true
    error.value = null

    try {
        await post<SessionInfo>('/api/login', {
            name: name.value.trim(),
            password: password.value,
        })
        window.location.assign(target())
    } catch (failure) {
        error.value = (failure as Error).message
        password.value = ''
    } finally {
        busy.value = false
    }
}

onMounted(() => {
    if (state.session !== null && (! state.session.authRequired || state.session.user !== null)) {
        window.location.assign(target())

        return
    }

    nameInput.value?.focus()
})
</script>

<template>
    <div class="login">
        <form class="card panel" @submit.prevent="submit">
            <div class="head">
                <span class="logo"><Layers class="icon" /></span>
                <div>
                    <h1>Sign in to Strata</h1>
                    <p class="muted">
                        <span
                            class="badge"
                            :class="state.session?.environment === 'production' ? 'error' : ''"
                        >
                            {{ state.session?.environment === 'production' ? 'Production' : 'Local' }}
                        </span>
                        {{ state.session?.environment === 'production'
                            ? 'Changes here affect live data'
                            : 'Development databases' }}
                    </p>
                </div>
            </div>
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
                <input v-model="password" class="input" type="password" autocomplete="current-password" required>
            </label>
            <div v-if="error" class="callout error">{{ error }}</div>
            <button class="btn primary submit" :disabled="busy || name.trim() === '' || password === ''">
                <span v-if="busy" class="spinner" />
                <LogIn v-else class="icon-sm" />
                Sign in
            </button>
        </form>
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
    gap: 16px;
    width: min(380px, 100%);
    padding: 28px;
    box-shadow: var(--shadow-lg);
}

.head {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 4px;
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

.submit {
    justify-content: center;
    height: 38px;
}
</style>
