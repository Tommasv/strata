<script setup lang="ts">
import { Clock, Database, Gauge, HardDrive, Layers, Lock, Plus, Server, Trash2 } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { get, post, type ServerOverview } from '../api'
import EnvironmentBadge from '../components/EnvironmentBadge.vue'
import { askConfirmation } from '../confirm'
import { bytes, count, relativeTime } from '../format'
import { connectionAddress, engineLabel, isKnownConnection, state } from '../state'

const route = useRoute()
const connectionId = computed(() => typeof route.params.connection === 'string' ? route.params.connection : null)
const connection = computed(() => state.connections.find((item) => item.id === connectionId.value) ?? null)
const databases = computed(() => (connectionId.value === null ? [] : state.databases[connectionId.value] ?? [])
    .filter((item) => ! item.system))
const overview = ref<ServerOverview | null>(null)
const sort = ref<'name' | 'size' | 'change'>('name')
const error = ref<string | null>(null)
const staleDays = 90
const largest = computed(() => Math.max(1, ...databases.value.map((item) => item.sizeBytes)))
const totals = computed(() => databases.value.reduce((sum, item) => ({
    size: sum.size + item.sizeBytes,
    tables: sum.tables + item.tables,
}), {
    size: 0,
    tables: 0,
}))
const activity = computed(() => new Map((overview.value?.databases ?? []).map((item) => [item.name, item])))
const ageDays = (value: string | null | undefined): number | null => value === null || value === undefined
    ? null
    : Math.floor((Date.now() - new Date(value.replace(' ', 'T')).getTime()) / 86400000)
const stale = computed(() => databases.value.filter((item) => (ageDays(activity.value.get(item.name)?.lastChange)
    ?? 0) >= staleDays))
const sorted = computed(() => [...databases.value].sort((a, b) => {
    if (sort.value === 'size') {
        return b.sizeBytes - a.sizeBytes
    }

    if (sort.value === 'change') {
        const changeOf = (name: string) => activity.value.get(name)?.lastChange ?? ''

        return changeOf(b.name).localeCompare(changeOf(a.name))
    }

    return a.name.localeCompare(b.name)
}))
const version = computed(() => overview.value?.version.split('-')[0] ?? '')
const uptime = computed(() => {
    const seconds = overview.value?.uptimeSeconds ?? 0
    const days = Math.floor(seconds / 86400)

    return days > 0 ? `${days} d ${Math.floor((seconds % 86400) / 3600)} h` : `${Math.floor(seconds / 3600)} h`
})

const missing = computed(() => connectionId.value !== null && state.connectionsLoaded && connection.value === null)

const load = async (id: string | null) => {
    overview.value = null

    if (id === null || ! isKnownConnection(id)) {
        return
    }

    try {
        overview.value = await get<ServerOverview>(`/api/c/${encodeURIComponent(id)}/server`)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const removeOrphan = async (item: ServerOverview['orphanStates'][number]) => {
    const answer = await askConfirmation({
        title: `Delete "${item.name}"?`,
        message: `The saved state belongs to ${item.sourceDatabase}, which no longer exists. Deleting frees `
            + `${bytes(item.sizeBytes)} and cannot be undone.`,
        action: 'Delete',
    })

    if (answer === null || connectionId.value === null) {
        return
    }

    await post(`/api/c/${encodeURIComponent(connectionId.value)}/states/${item.id}/delete`, {
        confirmed: true,
    })
    await load(connectionId.value)
}

watch([connectionId, () => state.connectionsLoaded], () => load(connectionId.value), {
    immediate: true,
})
</script>

<template>
    <div v-if="connectionId === null" class="page">
        <div class="hero">
            <span class="hero-icon"><Layers class="icon" /></span>
            <h1>Pick a database server</h1>
            <p v-if="state.session?.admin" class="muted">
                Add connections in Settings or in the connections file of this Strata instance.
            </p>
            <p v-else class="muted">Connections come from the connections file of this Strata instance.</p>
            <RouterLink v-if="state.session?.admin" to="/settings?add" class="btn primary">
                <Plus class="icon-sm" />Add connection
            </RouterLink>
        </div>
        <div class="connections">
            <RouterLink v-for="item in state.connections" :key="item.id" :to="`/c/${item.id}`" class="card connection">
                <span class="conn-icon" :style="{ background: item.color }"><Server class="icon" /></span>
                <div class="conn-text">
                    <strong>{{ item.label }}</strong>
                    <span class="mono muted">{{ connectionAddress(item) }}</span>
                    <span v-if="item.problem" class="error-text small">{{ item.problem }}</span>
                </div>
                <span class="conn-badges">
                    <EnvironmentBadge :environment="item.environment" />
                    <span class="badge" :class="item.mode === 'readOnly' ? '' : 'warning'">
                        {{ item.mode === 'readOnly' ? 'Read-only' : 'Read-write' }}
                    </span>
                </span>
            </RouterLink>
        </div>
    </div>

    <div v-else-if="missing" class="page">
        <div class="empty-state">
            <span class="empty-icon"><Server class="icon" /></span>
            <h3>Connection not available</h3>
            <p>{{ connectionId }} does not exist or your account has no access to it.</p>
            <RouterLink to="/" class="btn">Pick another connection</RouterLink>
        </div>
    </div>

    <div v-else class="page">
        <div class="page-head">
            <div class="title-row">
                <h1>{{ connection?.label ?? connectionId }}</h1>
                <span class="spacer" />
                <RouterLink :to="`/c/${connectionId}/server`" class="btn">
                    <Gauge class="icon-sm" />Status & variables
                </RouterLink>
            </div>
            <p class="muted">
                <template v-if="overview">
                    {{ engineLabel(connectionId) }} {{ version }} · running {{ uptime }} ·
                </template>
                press <span class="kbd">⌘K</span> to jump anywhere
            </p>
        </div>
        <div v-if="error" class="callout error">{{ error }}</div>
        <div class="stats">
            <div class="card stat-card">
                <span class="stat-icon"><Database class="icon" /></span>
                <div class="stat">
                    <span class="label">Databases</span>
                    <span class="value">{{ databases.length }}</span>
                    <span class="faint small">{{ count(totals.tables) }} tables</span>
                </div>
            </div>
            <div class="card stat-card">
                <span class="stat-icon"><HardDrive class="icon" /></span>
                <div class="stat">
                    <span class="label">Size on disk</span>
                    <span class="value">{{ bytes(totals.size) }}</span>
                </div>
            </div>
            <div class="card stat-card">
                <span class="stat-icon"><Layers class="icon" /></span>
                <div class="stat">
                    <span class="label">Saved states</span>
                    <span class="value">{{ bytes(overview?.stateBytes ?? 0) }}</span>
                </div>
            </div>
            <div class="card stat-card">
                <span class="stat-icon" :class="{ warn: stale.length > 0 }"><Clock class="icon" /></span>
                <div class="stat">
                    <span class="label">Unchanged {{ staleDays }}+ days</span>
                    <span class="value">{{ stale.length }}</span>
                </div>
            </div>
        </div>

        <div v-if="overview && overview.orphanStates.length > 0" class="card">
            <div class="card-head">
                <h3>Saved states of deleted databases</h3>
                <span class="badge warning">{{ overview.orphanStates.length }}</span>
            </div>
            <div v-for="item in overview.orphanStates" :key="item.id" class="orphan">
                <Layers class="icon-sm faint" />
                <strong>{{ item.name }}</strong>
                <span class="muted small">{{ item.sourceDatabase }} · {{ bytes(item.sizeBytes) }}</span>
                <span class="spacer" />
                <button class="btn ghost danger" @click="removeOrphan(item)"><Trash2 class="icon-sm" />Delete</button>
            </div>
        </div>

        <div class="card">
            <div class="card-head">
                <h3>Databases</h3>
                <span class="spacer" />
                <div class="segmented">
                    <button :class="{ active: sort === 'name' }" @click="sort = 'name'">Name</button>
                    <button :class="{ active: sort === 'size' }" @click="sort = 'size'">Size</button>
                    <button :class="{ active: sort === 'change' }" @click="sort = 'change'">Last change</button>
                </div>
            </div>
            <div v-if="databases.length === 0" class="empty-state">
                <span class="empty-icon"><Database class="icon" /></span>
                <h3>No databases</h3>
                <p>The connection works, but the user sees no databases besides the system ones.</p>
            </div>
            <table v-else class="data-table">
                <thead>
                    <tr>
                        <th>Name</th>
                        <th class="num">Tables</th>
                        <th>Size</th>
                        <th>Last change</th>
                        <th>States</th>
                        <th>Access</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="database in sorted" :key="database.name">
                        <td>
                            <RouterLink :to="`/c/${connectionId}/db/${database.name}`" class="db-link">
                                {{ database.name }}
                            </RouterLink>
                            <div class="faint small">{{ database.collation }}</div>
                        </td>
                        <td class="num">{{ database.tables }}</td>
                        <td>
                            <div class="size-cell">
                                <div class="progress">
                                    <span :style="{ width: `${(database.sizeBytes / largest) * 100}%` }" />
                                </div>
                                <span class="mono small">{{ bytes(database.sizeBytes) }}</span>
                            </div>
                        </td>
                        <td>
                            <template v-if="activity.get(database.name)?.lastChange">
                                <span
                                    class="small"
                                >
                                    {{ relativeTime(String(activity.get(database.name)?.lastChange)) }}
                                </span>
                                <span
                                    v-if="(ageDays(activity.get(database.name)?.lastChange) ?? 0) >= staleDays"
                                    class="badge warning stale"
                                >
                                    stale
                                </span>
                            </template>
                            <span v-else class="faint small">—</span>
                        </td>
                        <td>
                            <RouterLink
                                v-if="activity.get(database.name)?.states"
                                :to="`/c/${connectionId}/db/${database.name}/states`"
                                class="small"
                            >
                                {{ activity.get(database.name)?.states }} ·
                                {{ bytes(activity.get(database.name)?.stateBytes ?? 0) }}
                            </RouterLink>
                            <span v-else class="faint small">—</span>
                        </td>
                        <td>
                            <span v-if="database.writable" class="badge warning">Writable</span>
                            <span v-else class="badge" :title="database.writeBlockReason ?? ''">
                                <Lock class="icon-sm" />Read-only
                            </span>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
    </div>
</template>

<style scoped>
.hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 40px 0 16px;
    text-align: center;
}

.hero h1 {
    font-size: 22px;
    font-weight: 650;
}

.hero p {
    margin: 0;
}

.hero .btn {
    margin-top: 12px;
}

.hero-icon,
.stat-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.connections {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: 12px;
    max-width: 980px;
    width: 100%;
    margin: 0 auto;
}

.connection {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 16px;
    color: var(--text);
}

.connection:hover {
    border-color: var(--border-strong);
    text-decoration: none;
    box-shadow: var(--shadow);
}

.conn-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    color: #fff;
}

.conn-badges {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
}

.conn-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.title-row {
    display: flex;
    align-items: center;
    gap: 12px;
}

.title-row .btn:hover {
    text-decoration: none;
}

.page-head h1 {
    font-size: 21px;
    font-weight: 650;
}

.page-head p {
    margin: 4px 0 0;
}

.stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
}

.stat-card {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 16px;
}

.stat-icon {
    width: 38px;
    height: 38px;
    border-radius: 10px;
}

.stat-icon.warn {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.orphan {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
}

.orphan + .orphan {
    border-top: 1px solid var(--border);
}

.db-link {
    font-weight: 600;
}

.size-cell {
    display: flex;
    align-items: center;
    gap: 10px;
}

.size-cell .progress {
    width: 110px;
}

.stale {
    margin-left: 6px;
}

.small {
    font-size: 12px;
}

.data-table td {
    height: 46px;
}

@media (max-width: 1200px) {
    .stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

@media (width <= 900px) {
    .stats {
        gap: 10px;
    }

    .stat-card {
        gap: 10px;
        padding: 12px 14px;
    }

    .stat-icon {
        display: none;
    }

    .page-head .title-row {
        flex-wrap: wrap;
    }

    .page-head h1 {
        font-size: 19px;
    }
}
</style>
