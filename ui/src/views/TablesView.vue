<script setup lang="ts">
import { Eraser, Eye, FolderTree, Plus, Search, Table2, Trash2, X } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { base, get, post, type TableSummary } from '../api'
import CreateTableDialog from '../components/CreateTableDialog.vue'
import DangerDialog from '../components/DangerDialog.vue'
import { bytes, count } from '../format'
import { engineLabel, engineOf, featuresOf, loadDatabases } from '../state'

const props = defineProps<{
    writable: boolean
}>()

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const tables = ref<TableSummary[] | null>(null)
const filter = ref('')
const error = ref<string | null>(null)
const features = computed(() => featuresOf(connection))
const postgres = computed(() => engineLabel(connection) === 'PostgreSQL')
const sqlite = computed(() => engineLabel(connection) === 'SQLite')
const schema = ref<string | null>(null)
const schemas = computed(() => [...new Set((tables.value ?? []).map((table) => table.schema ?? ''))]
    .filter((name) => name !== ''))
const shown = computed(() => (tables.value ?? []).filter((table) => table.name.toLowerCase()
    .includes(filter.value.toLowerCase()) && (schema.value === null || table.schema === schema.value)))
const groups = computed(() => schemas.value
    .map((name) => ({
        name,
        tables: shown.value.filter((table) => table.schema === name),
    }))
    .filter((group) => group.tables.length > 0))
const sections = computed(() => features.value.schemas && schemas.value.length > 1
    ? groups.value
    : [
        {
            name: '',
            tables: shown.value,
        },
    ])
const columnCount = computed(() => (props.writable ? 2 : 0) + (features.value.schemas ? 4 : 6) - (sqlite.value ? 2 : 0))
const localName = (name: string, owner: string | null): string => owner !== null && name.startsWith(`${owner}.`)
    ? name.slice(owner.length + 1)
    : name
const largest = computed(() => Math.max(1, ...(tables.value ?? []).map((table) => table.sizeBytes)))

const selected = ref(new Set<string>())
const allShownSelected = computed(() => shown.value.length > 0
    && shown.value.every((table) => selected.value.has(table.name)))
const selectedViews = computed(() => (tables.value ?? [])
    .filter((table) => selected.value.has(table.name) && table.type === 'view').length)

type Pending = {
    action: 'drop' | 'truncate'
    tables: string[]
    statements: string[] | null
    cascaded: string[]
    ignoreForeignKeys: boolean
    saveState: boolean
    busy: boolean
    error: string | null
}

const pending = ref<Pending | null>(null)
const creating = ref(false)

const onCreated = async (name: string) => {
    creating.value = false
    await router.push(`/c/${connection}/db/${database}/t/${name}`)
}

const toggle = (name: string) => {
    const next = new Set(selected.value)

    if (next.has(name)) {
        next.delete(name)
    } else {
        next.add(name)
    }

    selected.value = next
}

const toggleAll = () => {
    const next = new Set(selected.value)

    for (const table of shown.value) {
        if (allShownSelected.value) {
            next.delete(table.name)
        } else {
            next.add(table.name)
        }
    }

    selected.value = next
}

const load = async () => {
    try {
        tables.value = await get<TableSummary[]>(`${base(connection, database)}/tables`)
        const names = new Set(tables.value.map((table) => table.name))
        selected.value = new Set([...selected.value].filter((name) => names.has(name)))
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const preview = async () => {
    const current = pending.value

    if (current === null) {
        return
    }

    current.statements = null
    current.error = null

    try {
        const plan = await post<{
            statements: string[]
            cascaded: string[]
        }>(`${base(connection, database)}/tables-action`, {
            tables: current.tables,
            action: current.action,
            ignoreForeignKeys: current.ignoreForeignKeys,
            preview: true,
        })
        current.statements = plan.statements
        current.cascaded = plan.cascaded
    } catch (failure) {
        current.error = (failure as Error).message
    }
}

const ask = (action: 'drop' | 'truncate', names: string[]) => {
    pending.value = {
        action,
        tables: names,
        statements: null,
        cascaded: [],
        ignoreForeignKeys: false,
        saveState: true,
        busy: false,
        error: null,
    }
    void preview()
}

watch(() => pending.value?.ignoreForeignKeys, (now, before) => {
    if (before !== undefined && now !== undefined) {
        void preview()
    }
})

const subject = computed(() => {
    const names = pending.value?.tables ?? []

    return names.length === 1 ? names[0] : `${names.length} tables`
})

const confirm = async (typed: string) => {
    const current = pending.value

    if (current === null) {
        return
    }

    current.busy = true
    current.error = null

    try {
        await post(`${base(connection, database)}/tables-action`, {
            tables: current.tables,
            action: current.action,
            ignoreForeignKeys: current.ignoreForeignKeys,
            saveState: current.saveState,
            confirmText: typed,
        })
        pending.value = null

        if (current.action === 'drop') {
            selected.value = new Set()
        }

        await Promise.all([load(), loadDatabases(connection)])
    } catch (failure) {
        current.error = (failure as Error).message
        current.busy = false
    }
}

onMounted(load)
</script>

<template>
    <div class="page">
        <div v-if="error" class="callout error">{{ error }}</div>
        <div class="card">
            <div class="card-head">
                <h3>Tables</h3>
                <span class="badge">{{ shown.length }} / {{ tables?.length ?? 0 }}</span>
                <span class="spacer" />
                <template v-if="props.writable && selected.size > 0">
                    <span class="selection">{{ selected.size }} selected</span>
                    <button
                        class="btn"
                        :disabled="selectedViews > 0"
                        :title="selectedViews > 0 ? 'Views have no rows to remove' : 'Remove all rows, keep the tables'"
                        @click="ask('truncate', [...selected])"
                    >
                        <Eraser class="icon-sm" />Empty
                    </button>
                    <button class="btn danger" @click="ask('drop', [...selected])">
                        <Trash2 class="icon-sm" />Delete
                    </button>
                    <button class="btn ghost icon-only" title="Clear the selection" @click="selected = new Set()">
                        <X class="icon-sm" />
                    </button>
                </template>
                <div v-if="features.schemas && schemas.length > 1" class="segmented" title="Schema">
                    <button :class="{ active: schema === null }" @click="schema = null">All schemas</button>
                    <button
                        v-for="name in schemas"
                        :key="name"
                        :class="{ active: schema === name }"
                        @click="schema = name"
                    >
                        {{ name }}
                    </button>
                </div>
                <label class="search-field">
                    <Search class="icon-sm icon" />
                    <input v-model="filter" class="input" placeholder="Filter tables">
                </label>
                <button v-if="props.writable" class="btn" @click="creating = true">
                    <Plus class="icon-sm" />New table
                </button>
            </div>
            <div v-if="tables === null" class="card-body skeletons">
                <div v-for="index in 6" :key="index" class="skeleton" />
            </div>
            <div v-else-if="shown.length === 0" class="empty-state">
                <span class="empty-icon"><Table2 class="icon" /></span>
                <h3>{{ tables.length === 0 ? 'No tables yet' : 'No table matches' }}</h3>
                <p>{{ tables.length === 0 ? 'This database is empty.' : 'Try a shorter filter.' }}</p>
            </div>
            <table v-else class="data-table">
                <thead>
                    <tr>
                        <th v-if="props.writable" class="check">
                            <input
                                type="checkbox"
                                :checked="allShownSelected"
                                :indeterminate="selected.size > 0 && ! allShownSelected"
                                title="Select all shown tables"
                                @change="toggleAll"
                            >
                        </th>
                        <th>Table</th>
                        <th v-if="! features.schemas && ! sqlite">Engine</th>
                        <th class="num">{{ sqlite ? 'Rows' : 'Rows (est.)' }}</th>
                        <th>Size</th>
                        <th v-if="! features.schemas" class="num">Next ID</th>
                        <th v-if="! sqlite">Comment</th>
                        <th v-if="props.writable" class="row-actions" />
                    </tr>
                </thead>
                <tbody v-for="section in sections" :key="section.name">
                    <tr v-if="section.name !== ''" class="schema-row">
                        <td :colspan="columnCount">
                            <span class="schema-label">
                                <FolderTree class="icon-sm" />{{ section.name }}
                                <span class="faint">{{ section.tables.length }}</span>
                            </span>
                        </td>
                    </tr>
                    <tr v-for="table in section.tables" :key="table.name" :class="{ picked: selected.has(table.name) }">
                        <td v-if="props.writable" class="check">
                            <input type="checkbox" :checked="selected.has(table.name)" @change="toggle(table.name)">
                        </td>
                        <td>
                            <RouterLink :to="`/c/${connection}/db/${database}/t/${table.name}`" class="table-link">
                                <Eye v-if="table.type === 'view'" class="icon-sm faint" />
                                <Table2 v-else class="icon-sm faint" />
                                {{ section.name === '' ? table.name : localName(table.name, table.schema) }}
                            </RouterLink>
                            <span v-if="table.type !== 'table'" class="badge info type">{{ table.type }}</span>
                        </td>
                        <td v-if="! features.schemas && ! sqlite" class="muted">{{ table.engine ?? '—' }}</td>
                        <td class="num">{{ count(table.estimatedRows) }}</td>
                        <td>
                            <div class="size-cell">
                                <div
                                    class="progress"
                                >
                                    <span :style="{ width: `${(table.sizeBytes / largest) * 100}%` }" />
                                </div>
                                <span class="mono small">{{ bytes(table.sizeBytes) }}</span>
                            </div>
                        </td>
                        <td v-if="! features.schemas" class="num muted">{{ table.autoIncrement ?? '' }}</td>
                        <td v-if="! sqlite" class="muted">{{ table.type === 'view' ? '' : table.comment }}</td>
                        <td v-if="props.writable" class="row-actions">
                            <button
                                v-if="table.type !== 'view'"
                                class="btn ghost icon-only"
                                title="Empty the table"
                                @click="ask('truncate', [table.name])"
                            >
                                <Eraser class="icon-sm" />
                            </button>
                            <button
                                class="btn ghost icon-only danger"
                                :title="table.type === 'view' ? 'Delete the view' : 'Delete the table'"
                                @click="ask('drop', [table.name])"
                            >
                                <Trash2 class="icon-sm" />
                            </button>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
        <CreateTableDialog
            v-if="creating"
            :connection="connection"
            :database="database"
            :engine="engineOf(connection)"
            @close="creating = false"
            @created="onCreated"
        />
        <DangerDialog
            v-if="pending"
            :title="pending.action === 'drop' ? `Delete ${subject}` : `Empty ${subject}`"
            :message="pending.action === 'drop'
                ? 'The tables are removed together with all their rows.'
                : 'All rows are removed; the tables, columns and indexes stay. '
                    + (postgres ? 'Identity columns start from 1 again.' : 'Auto-increment starts from 1 again.')"
            :code="pending.statements === null ? null : pending.statements.join(';\n') + ';'"
            :expected="pending.tables.length === 1 ? pending.tables[0] : database"
            :action="pending.action === 'drop' ? 'Delete' : 'Empty'"
            :busy="pending.busy"
            :error="pending.error"
            @confirm="confirm"
            @close="pending = null"
        >
            <div class="options">
                <label class="switch">
                    <input v-model="pending.saveState" type="checkbox" :disabled="pending.busy">
                    <span class="track" />
                    Save a state of {{ database }} first, so you can go back
                </label>
                <label v-if="features.ignoreForeignKeys" class="switch">
                    <input v-model="pending.ignoreForeignKeys" type="checkbox" :disabled="pending.busy">
                    <span class="track" />
                    <template v-if="! postgres">Ignore foreign key checks</template>
                    <template v-else-if="pending.action === 'truncate'">
                        Also empty the tables that reference them (CASCADE)
                    </template>
                    <template v-else>Also remove the foreign keys and views that depend on them (CASCADE)</template>
                </label>
                <p v-if="pending.ignoreForeignKeys && ! postgres" class="faint small hint">
                    Rows in other tables may be left pointing to rows that no longer exist.
                </p>
                <div v-else-if="pending.ignoreForeignKeys && pending.statements !== null" class="cascade">
                    <template v-if="pending.cascaded.length > 0">
                        <span v-if="pending.action === 'truncate'" class="small">These tables are emptied too:</span>
                        <span v-else class="small">These are removed too:</span>
                        <ul>
                            <li v-for="item in pending.cascaded" :key="item" class="mono small">{{ item }}</li>
                        </ul>
                    </template>
                    <span v-else class="faint small">No other table or view depends on the selected tables.</span>
                </div>
            </div>
        </DangerDialog>
    </div>
</template>

<style scoped>
.cascade {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--warning-soft);
}

.cascade ul {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.cascade li {
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--surface);
}

.search-field {
    width: 240px;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.table-link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
}

.type {
    margin-left: 8px;
}

.size-cell {
    display: flex;
    align-items: center;
    gap: 10px;
    white-space: nowrap;
}

.size-cell .progress {
    width: 100px;
}

.small {
    font-size: 12px;
}

.check {
    width: 36px;
    padding-right: 0;
}

.check input {
    display: block;
    accent-color: var(--accent);
}

tr.picked td {
    background: var(--accent-soft);
}

.selection {
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 600;
    white-space: nowrap;
}

.row-actions {
    width: 80px;
    text-align: right;
    white-space: nowrap;
}

.row-actions .btn {
    opacity: 0;
}

tr:hover .row-actions .btn,
.row-actions .btn:focus-visible {
    opacity: 1;
}

.row-actions .btn.danger:hover {
    color: var(--error-text);
    background: var(--error-soft);
}

.options {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.hint {
    margin: -4px 0 0 46px;
}

.schema-row td,
.data-table tbody tr.schema-row:hover td {
    padding-top: 14px;
    padding-bottom: 6px;
    background: var(--surface-2);
}

.schema-label {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text-2);
    font-size: 12px;
    font-weight: 650;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}
</style>
