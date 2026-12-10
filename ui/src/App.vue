<script setup lang="ts">
import {
    ChevronDown,
    Layers,
    LogOut,
    Menu,
    Monitor,
    Moon,
    Search,
    Settings,
    Sun,
    UserRound,
    X,
} from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ConfirmDialog from './components/ConfirmDialog.vue'
import EnvironmentBadge from './components/EnvironmentBadge.vue'
import CommandPalette from './components/CommandPalette.vue'
import DatabaseSidebar from './components/DatabaseSidebar.vue'
import NewDatabaseDialog from './components/NewDatabaseDialog.vue'
import { isKnownConnection, loadConnections, loadDatabases, signOut, state } from './state'
import { cycleTheme, darkTheme, themeMode } from './theme'

const route = useRoute()
const router = useRouter()
const sidebar = ref<InstanceType<typeof DatabaseSidebar> | null>(null)
const creating = ref(false)
const palette = ref(false)
const navOpen = ref(false)
const connectionId = computed(() => typeof route.params.connection === 'string' ? route.params.connection : null)
const databaseName = computed(() => typeof route.params.database === 'string' ? route.params.database : null)
const connection = computed(() => state.connections.find((item) => item.id === connectionId.value) ?? null)
const themeLabel = computed(() => `Theme: ${themeMode.value}`)
const signingIn = computed(() => route.path === '/login')
const production = computed(() => state.session?.environment === 'production')

const edge = computed(() => {
    if (connection.value !== null) {
        return `env-${connection.value.environment}`
    }

    return production.value ? 'env-production' : ''
})

const titlePrefixes: Record<string, string> = {
    'env-staging': 'STAGING · ',
    'env-production': 'PRODUCTION · ',
}

watch(edge, (value) => {
    document.title = `${titlePrefixes[value] ?? ''}Strata`
}, {
    immediate: true,
})

const barTokens: Record<string, string> = {
    'env-local': '--env-local-bar',
    'env-staging': '--env-staging-bar',
    'env-production': '--env-production-bar',
}

const barToken = computed(() => signingIn.value ? '--bg' : barTokens[edge.value] ?? '--surface')

const themeColor = document.createElement('meta')

themeColor.name = 'theme-color'
document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove())
document.head.append(themeColor)

watch([barToken, darkTheme], ([token]) => {
    themeColor.content = window.getComputedStyle(document.documentElement).getPropertyValue(token).trim()
}, {
    immediate: true,
})

watch(() => route.fullPath, () => {
    navOpen.value = false
})

const switchConnection = (event: Event) => router.push(`/c/${(event.target as HTMLSelectElement).value}`)

const onKey = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement

    if (event.key === 'Escape' && navOpen.value) {
        navOpen.value = false

        return
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && connectionId.value !== null) {
        event.preventDefault()
        palette.value = ! palette.value

        return
    }

    if (event.key === '/' && ! ['INPUT', 'TEXTAREA'].includes(target.tagName) && ! target.isContentEditable) {
        event.preventDefault()
        navOpen.value = window.matchMedia('(width <= 900px)').matches
        sidebar.value?.focusSearch()
    }
}

watch([connectionId, () => state.connectionsLoaded], async ([id]) => {
    if (id !== null && isKnownConnection(id) && state.databases[id] === undefined) {
        await loadDatabases(id)
    }
}, {
    immediate: true,
})

onMounted(async () => {
    window.addEventListener('keydown', onKey)

    if (signingIn.value || window.location.pathname === '/login') {
        return
    }

    if (state.session?.setupRequired === true
        || (state.session?.authRequired === true && state.session.user === null)) {
        window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`)

        return
    }

    if (state.session?.level === 'enroll') {
        if (window.location.pathname !== '/account') {
            await router.replace('/account')
        }

        return
    }

    await loadConnections()

    if (route.path === '/' && state.connections.length === 1) {
        await router.replace(`/c/${state.connections[0].id}`)
    }
})

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
    <RouterView v-if="signingIn" />
    <template v-else>
        <header class="topbar" :class="[edge, { inside: connectionId && connection }]">
            <button
                v-if="connectionId && connection"
                class="btn ghost icon-only nav-toggle"
                :title="navOpen ? 'Close databases' : 'Databases'"
                :aria-expanded="navOpen"
                @click="navOpen = ! navOpen"
            >
                <X v-if="navOpen" class="icon" />
                <Menu v-else class="icon" />
            </button>
            <RouterLink to="/" class="brand">
                <span class="logo"><Layers class="icon" /></span>
                <span class="brand-name">Strata</span>
                <span class="brand-tag" :class="{ production }">
                    {{ production ? 'production' : 'local databases' }}
                </span>
            </RouterLink>
            <button v-if="connectionId && connection" class="jump" title="Jump to… (⌘K)" @click="palette = true">
                <Search class="icon-sm" />
                <span>Jump to…</span>
                <span class="kbd">⌘K</span>
            </button>
            <div class="topbar-right">
                <div v-if="state.connections.length > 0" class="connection-chip">
                    <span class="conn-dot" :style="{ background: connection?.color ?? 'var(--faint)' }" />
                    <select :value="connectionId ?? ''" title="Connection" @change="switchConnection">
                        <option v-if="connectionId === null" value="" disabled>Choose a connection</option>
                        <option v-for="item in state.connections" :key="item.id" :value="item.id">
                            {{ item.label }}{{ item.environment === 'local' ? '' : ` · ${item.environment}` }}
                        </option>
                    </select>
                    <ChevronDown class="icon-sm faint chevron" />
                    <span
                        v-if="connection"
                        class="mono faint host"
                        :title="connection.via === null ? '' : `SSH tunnel via ${connection.via}`"
                    >
                        {{ connection.engine === 'sqlite' ? connection.host : `${connection.host}:${connection.port}` }}
                        <template v-if="connection.via !== null">· SSH</template>
                    </span>
                </div>
                <EnvironmentBadge v-if="connection" :environment="connection.environment" />
                <span
                    v-if="connection"
                    class="badge mode-badge"
                    :class="connection.mode === 'readOnly' ? '' : 'warning'"
                >
                    {{ connection.mode === 'readOnly' ? 'Read-only' : 'Read-write' }}
                </span>
                <div v-if="state.session?.user" class="user-chip" :class="{ active: route.path === '/account' }">
                    <RouterLink to="/account" class="user-link" title="Your account">
                        <UserRound class="icon-sm" />
                        <span class="user-name">{{ state.session.user }}</span>
                    </RouterLink>
                    <button
                        class="btn ghost icon-only small"
                        :title="`Sign out ${state.session.user}`"
                        @click="signOut"
                    >
                        <LogOut class="icon-sm" />
                    </button>
                </div>
                <RouterLink
                    v-if="state.session?.admin"
                    to="/settings"
                    class="btn ghost icon-only"
                    :class="{ active: route.path === '/settings' }"
                    title="Settings"
                >
                    <Settings class="icon" />
                </RouterLink>
                <button class="btn ghost icon-only" :title="themeLabel" @click="cycleTheme">
                    <Monitor v-if="themeMode === 'system'" class="icon" />
                    <Sun v-else-if="themeMode === 'light'" class="icon" />
                    <Moon v-else class="icon" />
                </button>
            </div>
        </header>
        <div class="shell">
            <div v-if="navOpen" class="nav-backdrop" @click="navOpen = false" />
            <aside v-if="connectionId && connection" class="sidebar" :class="{ open: navOpen }">
                <DatabaseSidebar
                    ref="sidebar"
                    :connection="connection"
                    :database="databaseName"
                    @create="creating = true"
                />
            </aside>
            <main class="main scroll">
                <div v-if="state.error" class="page">
                    <div class="callout error">{{ state.error }}</div>
                </div>
                <RouterView :key="`${connectionId}/${databaseName}`" />
            </main>
        </div>
        <ConfirmDialog />
        <CommandPalette
            v-if="palette && connectionId"
            :connection="connectionId"
            :database="databaseName"
            @close="palette = false"
            @new-database="creating = true"
        />
        <NewDatabaseDialog v-if="creating && connectionId" :connection="connectionId" @close="creating = false" />
    </template>
</template>

<style scoped>
.topbar {
    position: sticky;
    top: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    height: 56px;
    padding: 0 16px 0 18px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
}

.brand {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--text);
}

.brand:hover {
    text-decoration: none;
}

.logo {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: linear-gradient(135deg, #6e6ef7, #4a3fd1);
    color: #fff;
    box-shadow: 0 2px 6px rgb(91 91 214 / 0.35);
}

.brand-name {
    font-weight: 700;
    font-size: 15px;
    letter-spacing: -0.01em;
}

.brand-tag {
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--subtle);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
}

.brand-tag.production {
    background: var(--error-soft);
    color: var(--error-text);
    font-weight: 650;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

.topbar.env-local {
    --env-bar: var(--env-local-bar);
}

.topbar.env-staging {
    --env-bar: var(--env-staging-bar);
}

.topbar.env-production {
    --env-bar: var(--env-production-bar);
}

.topbar.env-local,
.topbar.env-staging,
.topbar.env-production {
    --text: #fff;
    --text-2: rgb(255 255 255 / 0.9);
    --muted: rgb(255 255 255 / 0.78);
    --faint: rgb(255 255 255 / 0.66);
    --border: rgb(255 255 255 / 0.22);
    --border-strong: rgb(255 255 255 / 0.4);
    --surface: rgb(255 255 255 / 0.12);
    --surface-2: rgb(255 255 255 / 0.12);
    --subtle: rgb(255 255 255 / 0.16);
    --hover: rgb(255 255 255 / 0.14);
    --accent-soft: rgb(255 255 255 / 0.2);
    --accent-text: #fff;
    background: var(--env-bar);
    border-bottom-color: rgb(0 0 0 / 0.18);
    color: var(--text);
    color-scheme: dark;
}

.user-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: inherit;
    text-decoration: none;
}

.user-chip:hover,
.user-chip.active {
    border-color: var(--border-strong);
    color: var(--text);
}

.user-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 2px 0 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 600;
}

.jump {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    width: min(360px, 32vw);
    height: 32px;
    padding: 0 8px 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--faint);
    font-size: 13px;
}

.jump:hover {
    border-color: var(--border-strong);
    color: var(--muted);
}

.jump span:first-of-type {
    flex: 1;
    text-align: left;
}

.topbar-right {
    display: flex;
    align-items: center;
    gap: 8px;
}

.topbar-right .btn.active {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.connection-chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    font-size: 13px;
}

.connection-chip select {
    appearance: none;
    border: none;
    background: transparent;
    padding: 0;
    font-weight: 600;
    cursor: pointer;
}

.connection-chip select:focus-visible {
    outline: none;
}

.connection-chip .chevron {
    margin-left: -4px;
    pointer-events: none;
}

.connection-chip .host {
    font-size: 12px;
    padding-left: 8px;
    border-left: 1px solid var(--border);
}

.conn-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
}

.shell {
    display: flex;
    flex: 1;
    min-height: 0;
}

.sidebar {
    display: flex;
    flex-direction: column;
    width: 264px;
    flex-shrink: 0;
    background: var(--surface);
    border-right: 1px solid var(--border);
}

.main {
    flex: 1;
    min-width: 0;
    background: var(--bg);
}

.nav-toggle,
.nav-backdrop {
    display: none;
}

.btn.small {
    width: 28px;
    height: 28px;
}

@media (max-width: 1100px) {
    .brand-tag:not(.production),
    .connection-chip .host {
        display: none;
    }

    .sidebar {
        width: 224px;
    }
}

@media (width <= 900px) {
    .topbar {
        gap: 8px;
        padding: 0 10px;
    }

    .nav-toggle {
        display: inline-grid;
        flex-shrink: 0;
    }

    .brand {
        margin-right: auto;
    }

    .jump {
        width: 32px;
        padding: 0;
        justify-content: center;
        flex-shrink: 0;
    }

    .jump span {
        display: none;
    }

    .topbar-right {
        min-width: 0;
        gap: 6px;
    }

    .connection-chip {
        min-width: 0;
    }

    .connection-chip select {
        min-width: 0;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .shell {
        position: relative;
    }

    .sidebar {
        position: fixed;
        top: 56px;
        bottom: 0;
        left: 0;
        z-index: 40;
        width: min(320px, 86vw);
        box-shadow: var(--shadow-lg);
        visibility: hidden;
        transform: translateX(-105%);
        transition: transform 0.2s ease, visibility 0s linear 0.2s;
    }

    .sidebar.open {
        visibility: visible;
        transform: none;
        transition: transform 0.2s ease;
    }

    .nav-backdrop {
        display: block;
        position: fixed;
        inset: 56px 0 0;
        z-index: 39;
        background: rgb(10 10 14 / 0.4);
    }

    .mode-badge {
        display: none;
    }
}

@media (width <= 560px) {
    .brand-name,
    .brand-tag:not(.production),
    .user-name {
        display: none;
    }

    .brand-tag.production {
        padding: 2px 6px;
        font-size: 10.5px;
    }

    .connection-chip {
        padding: 0 10px;
    }

    .connection-chip select {
        max-width: 120px;
    }

    .topbar.inside .brand {
        display: none;
    }

    .topbar.inside .jump {
        margin-right: auto;
    }

    .user-chip {
        padding: 0;
        border: none;
    }

    .user-chip > .icon-sm {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .sidebar {
        transition: none;
    }
}
</style>
