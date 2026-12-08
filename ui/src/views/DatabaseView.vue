<script setup lang="ts">
import {
    Activity,
    ArrowDownUp,
    ChevronDown,
    CodeXml,
    Copy,
    Database,
    Gauge,
    GitCompare,
    Layers,
    Lock,
    Network,
    PenLine,
    Search,
    ShieldCheck,
    SquareTerminal,
    Table2,
    Trash2,
} from 'lucide-vue-next'
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { base, post } from '../api'
import DangerDialog from '../components/DangerDialog.vue'
import DatabaseActionDialog from '../components/DatabaseActionDialog.vue'
import { bytes, count } from '../format'
import { databaseInfo, featuresOf, loadDatabases, state } from '../state'

const route = useRoute()
const router = useRouter()
const connectionId = computed(() => String(route.params.connection))
const database = computed(() => String(route.params.database))
const info = computed(() => databaseInfo(connectionId.value, database.value))
const connection = computed(() => state.connections.find((item) => item.id === connectionId.value) ?? null)
const root = computed(() => `/c/${connectionId.value}/db/${database.value}`)
const features = computed(() => featuresOf(connectionId.value))
const tabs = computed(() => [
    {
        to: root.value,
        label: 'Tables',
        icon: Table2,
    },
    {
        to: `${root.value}/query`,
        label: 'Query',
        icon: SquareTerminal,
    },
    {
        to: `${root.value}/states`,
        label: 'States',
        icon: Layers,
    },
    {
        to: `${root.value}/relations`,
        label: 'Relations',
        icon: Network,
    },
    {
        to: `${root.value}/objects`,
        label: 'Objects',
        icon: CodeXml,
    },
    ...features.value.schemaCompare
        ? [
            {
                to: `${root.value}/compare`,
                label: 'Compare',
                icon: GitCompare,
            },
        ]
        : [],
    ...features.value.liveQueries
        ? [
            {
                to: `${root.value}/live`,
                label: 'Live queries',
                icon: Activity,
            },
        ]
        : [],
    ...features.value.slowQueries
        ? [
            {
                to: `${root.value}/slow`,
                label: 'Slow queries',
                icon: Gauge,
            },
        ]
        : [],
    ...connection.value?.engine === 'mariadb'
        ? [
            {
                to: `${root.value}/migration-check`,
                label: 'Migration check',
                icon: ShieldCheck,
            },
        ]
        : [],
    {
        to: `${root.value}/search`,
        label: 'Search',
        icon: Search,
    },
    {
        to: `${root.value}/transfer`,
        label: 'Import & export',
        icon: ArrowDownUp,
    },
])
const menuOpen = ref(false)
const action = ref<'duplicate' | 'rename' | 'anonymize' | null>(null)
const writableConnection = computed(() => connection.value?.mode === 'readWrite')

const open = (mode: 'duplicate' | 'rename' | 'anonymize') => {
    menuOpen.value = false
    action.value = mode
}

const dropping = ref<{
    sql: string | null
    saveState: boolean
    busy: boolean
    error: string | null
} | null>(null)

const openDrop = async () => {
    menuOpen.value = false
    dropping.value = {
        sql: null,
        saveState: true,
        busy: false,
        error: null,
    }

    try {
        const preview = await post<{
            sql: string
        }>(`${base(connectionId.value, database.value)}/drop`, {
            preview: true,
        })

        if (dropping.value !== null) {
            dropping.value.sql = preview.sql
        }
    } catch (failure) {
        if (dropping.value !== null) {
            dropping.value.error = (failure as Error).message
        }
    }
}

const confirmDrop = async (typed: string) => {
    const current = dropping.value

    if (current === null) {
        return
    }

    current.busy = true
    current.error = null

    try {
        await post(`${base(connectionId.value, database.value)}/drop`, {
            confirmText: typed,
            saveState: current.saveState,
        })
        dropping.value = null
        await loadDatabases(connectionId.value)
        await router.push('/')
    } catch (failure) {
        current.error = (failure as Error).message
        current.busy = false
    }
}

const isActive = (to: string, label: string): boolean => route.path === to
    || (label === 'Tables' && route.path.startsWith(`${root.value}/t/`))

const tabsNav = ref<HTMLElement | null>(null)

watch(() => route.path, async () => {
    await nextTick()
    tabsNav.value?.querySelector('.tab.active')?.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
    })
}, {
    immediate: true,
})
</script>

<template>
    <div class="db-header">
        <div class="title-row">
            <span class="title-icon" :style="{ background: connection?.color ?? 'var(--accent)' }">
                <Database class="icon" />
            </span>
            <div class="title-text">
                <span class="faint small">{{ connection?.label }}</span>
                <h1>{{ database }}</h1>
            </div>
            <span v-if="info?.writable" class="badge warning">Writable</span>
            <span v-else class="badge" :title="info?.writeBlockReason ?? ''"><Lock class="icon-sm" />Read-only</span>
            <span class="spacer" />
            <span v-if="info" class="muted small meta">
                {{ info.tables }} tables · ~{{ count(info.estimatedRows) }} rows · {{ bytes(info.sizeBytes) }}
            </span>
            <div v-if="writableConnection && ! info?.system" class="menu-wrap">
                <button class="btn" @click="menuOpen = ! menuOpen">Actions<ChevronDown class="icon-sm" /></button>
                <div v-if="menuOpen" class="menu card" @mouseleave="menuOpen = false">
                    <button v-if="features.duplicate" @click="open('duplicate')">
                        <Copy class="icon-sm" />Duplicate…
                    </button>
                    <button v-if="features.anonymize" @click="open('anonymize')">
                        <ShieldCheck class="icon-sm" />Anonymized copy…
                    </button>
                    <button
                        v-if="features.rename"
                        :disabled="! info?.writable"
                        @click="open('rename')"
                    >
                        <PenLine class="icon-sm" />Rename…
                    </button>
                    <span v-if="features.duplicate || features.anonymize || features.rename" class="menu-separator" />
                    <button class="danger-item" :disabled="! info?.writable" @click="openDrop">
                        <Trash2 class="icon-sm" />Delete database…
                    </button>
                </div>
            </div>
        </div>
        <p v-if="info && ! info.writable && info.writeBlockReason" class="faint small reason">
            {{ info.writeBlockReason }}
        </p>
        <nav ref="tabsNav" class="tabs">
            <RouterLink
                v-for="tab in tabs"
                :key="tab.to"
                :to="tab.to"
                class="tab"
                :class="{ active: isActive(tab.to, tab.label) }"
            >
                <component :is="tab.icon" class="icon-sm" />
                {{ tab.label }}
            </RouterLink>
        </nav>
    </div>
    <RouterView :key="route.path" :writable="info?.writable ?? false" />
    <DatabaseActionDialog
        v-if="action"
        :connection="connectionId"
        :database="database"
        :mode="action"
        @close="action = null"
    />
    <DangerDialog
        v-if="dropping"
        :title="`Delete database ${database}`"
        :message="info?.tables === 1
            ? 'Its table and all data are removed.'
            : `All ${info?.tables ?? ''} tables and their data are removed.`"
        :code="dropping.sql"
        :expected="database"
        action="Delete database"
        :busy="dropping.busy"
        :error="dropping.error"
        @confirm="confirmDrop"
        @close="dropping = null"
    >
        <label class="switch">
            <input v-model="dropping.saveState" type="checkbox" :disabled="dropping.busy">
            <span class="track" />
            Save a state first, so the data can be restored into a new database of the same name
        </label>
    </DangerDialog>
</template>

<style scoped>
.db-header {
    padding: 18px 24px 0;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
}

.title-row {
    display: flex;
    align-items: center;
    gap: 12px;
}

.title-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    color: #fff;
}

.title-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.title-icon,
.title-row .badge,
.menu-wrap {
    flex-shrink: 0;
}

h1 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

h1 {
    font-size: 21px;
    font-weight: 650;
    line-height: 1.2;
}

.small {
    font-size: 12px;
}

.reason {
    margin: 6px 0 0 50px;
}

.menu-wrap {
    position: relative;
}

.menu {
    position: absolute;
    right: 0;
    top: 38px;
    z-index: 30;
    display: flex;
    flex-direction: column;
    min-width: 210px;
    padding: 4px;
    box-shadow: var(--shadow-lg);
}

.menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
}

.menu button:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
}

.menu-separator {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
}

.menu .danger-item {
    color: var(--error-text);
}

.menu .danger-item:hover:not(:disabled) {
    background: var(--error-soft);
    color: var(--error-text);
}

.menu button:disabled {
    opacity: 0.45;
    cursor: default;
}

.tabs {
    display: flex;
    gap: 4px;
    margin-top: 14px;
    overflow-x: auto;
    scrollbar-width: none;
}

.tab {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 9px 10px 11px;
    border-bottom: 2px solid transparent;
    color: var(--muted);
    font-size: 13.5px;
    font-weight: 500;
    white-space: nowrap;
}

.tab:hover {
    color: var(--text);
    text-decoration: none;
}

.tab.active {
    color: var(--text);
    border-bottom-color: var(--accent);
}

.tab.active .icon-sm {
    color: var(--accent-text);
}

@media (max-width: 1100px) {
    .meta {
        display: none;
    }

    .tabs {
        gap: 0;
    }

    .tab {
        padding: 9px 8px 11px;
        font-size: 13px;
    }

    .tab .icon-sm {
        display: none;
    }
}

@media (width <= 900px) {
    .db-header {
        padding: 14px 16px 0;
    }

    .title-row {
        gap: 10px;
    }

    .title-icon {
        width: 34px;
        height: 34px;
    }

    .reason {
        margin-left: 44px;
    }

    .tabs {
        margin: 10px -16px 0;
        padding: 0 8px;
    }
}

@media (width <= 560px) {
    .title-row .badge {
        padding: 0 6px;
        font-size: 11px;
    }
}
</style>
