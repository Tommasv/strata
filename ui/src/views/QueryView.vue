<script setup lang="ts">
import {
    Bot,
    ChartColumn,
    CircleAlert,
    Clock,
    Download,
    Gauge,
    History,
    PenLine,
    Play,
    Plus,
    Search,
    Sparkles,
    SquareTerminal,
    Star,
    Table2,
    WandSparkles,
    X,
} from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import {
    base,
    draftKey,
    get,
    incomingDraftKey,
    post,
    withConfirmation,
    type AdvisorReport,
    type CellValue,
    type HistoryEntry,
    type QueryResult,
    type Relations,
} from '../api'
import AdvisorPanel from '../components/AdvisorPanel.vue'
import AiPanel from '../components/AiPanel.vue'
import ResultChart from '../components/ResultChart.vue'
import SqlEditor from '../components/SqlEditor.vue'
import { cell, count, relativeTime } from '../format'
import { engineOf, state } from '../state'

const props = defineProps<{
    writable: boolean
}>()

type QueryTab = {
    id: string
    name: string
    sql: string
}

type TabOutput = {
    results: QueryResult[]
    charted: Set<number>
    error: string | null
}

const route = useRoute()
const connection = String(route.params.connection)
const readMode = computed(() => engineOf(connection) === 'sqlite'
    ? 'on a read-only connection'
    : 'in a read-only transaction with a timeout')
const database = String(route.params.database)
const root = base(connection, database)
const storageKey = draftKey(connection, database)
const tabsKey = `${storageKey}:tabs`
const stored = (key: string): string | null => {
    try {
        return window.localStorage.getItem(key)
    } catch {
        return null
    }
}

const store = (key: string, value: string | null) => {
    try {
        if (value === null) {
            window.localStorage.removeItem(key)
        } else {
            window.localStorage.setItem(key, value)
        }
    } catch {
        return
    }
}

const newTabId = (): string => Math.random().toString(36).slice(2, 10)

const readTabs = (): QueryTab[] => {
    try {
        const parsed = JSON.parse(stored(tabsKey) ?? 'null') as QueryTab[] | null

        if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed
        }
    } catch {
        store(tabsKey, null)
    }

    return [{
        id: newTabId(),
        name: 'Query 1',
        sql: stored(storageKey) ?? '',
    }]
}

const tabs = ref<QueryTab[]>(readTabs())
const activeTab = ref(stored(`${tabsKey}:active`) ?? tabs.value[0].id)

if (! tabs.value.some((tab) => tab.id === activeTab.value)) {
    activeTab.value = tabs.value[0].id
}

const outputs = new Map<string, TabOutput>()
const renamingTab = ref<string | null>(null)
const renameInput = ref<HTMLInputElement[] | null>(null)
const sql = ref(tabs.value.find((tab) => tab.id === activeTab.value)?.sql ?? '')
const schema = ref<Record<string, string[]>>({})
const results = ref<QueryResult[]>([])
const charted = ref(new Set<number>())
const report = ref<AdvisorReport | null>(null)
const reportSql = ref('')
const history = ref<HistoryEntry[]>([])
const search = ref('')
const favorites = ref(false)
const error = ref<string | null>(null)
const busy = ref(false)
const panel = ref<'results' | 'advisor' | 'ai'>('results')
const aiOpened = ref(0)
const connectionInfo = computed(() => state.connections.find((item) => item.id === connection) ?? null)

const numericCache = new WeakMap<QueryResult, Set<string>>()

const numericColumns = (result: QueryResult): Set<string> => {
    const cached = numericCache.get(result)

    if (cached !== undefined) {
        return cached
    }

    const numeric = new Set(result.columns.filter((column) => {
        const values = result.rows.map((row) => row[column]).filter((value) => value !== null)

        return values.length > 0 && values.every((value) => typeof value === 'number'
            || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) && value.length < 20))
    }))
    numericCache.set(result, numeric)

    return numeric
}

const chartable = (result: QueryResult): boolean => result.rows.length > 0 && numericColumns(result).size > 0

const showChart = (index: number, chart: boolean) => {
    const next = new Set(charted.value)

    if (chart) {
        next.add(index)
    } else {
        next.delete(index)
    }

    charted.value = next
}

const resultCellClass = (result: QueryResult, column: string, value: CellValue) => ({
    'cell-null': value === null,
    num: numericColumns(result).has(column),
})

const saveTabs = () => {
    store(tabsKey, JSON.stringify(tabs.value))
    store(`${tabsKey}:active`, activeTab.value)
}

const saveDraft = (value: string) => {
    sql.value = value
    const tab = tabs.value.find((item) => item.id === activeTab.value)

    if (tab !== undefined) {
        tab.sql = value
    }

    saveTabs()
}

const switchTab = (id: string) => {
    if (id === activeTab.value) {
        return
    }

    outputs.set(activeTab.value, {
        results: results.value,
        charted: charted.value,
        error: error.value,
    })
    activeTab.value = id
    const output = outputs.get(id)
    results.value = output?.results ?? []
    charted.value = output?.charted ?? new Set()
    error.value = output?.error ?? null
    editing.value = null
    panel.value = 'results'
    sql.value = tabs.value.find((tab) => tab.id === id)?.sql ?? ''
    saveTabs()
}

const addTab = (text = '') => {
    const used = new Set(tabs.value.map((tab) => tab.name))
    let number = tabs.value.length + 1

    while (used.has(`Query ${number}`)) {
        number++
    }

    const tab = {
        id: newTabId(),
        name: `Query ${number}`,
        sql: text,
    }
    tabs.value.push(tab)
    switchTab(tab.id)
}

const closeTab = (id: string) => {
    const index = tabs.value.findIndex((tab) => tab.id === id)

    if (tabs.value.length === 1) {
        outputs.delete(id)
        results.value = []
        error.value = null
        saveDraft('')

        return
    }

    if (id === activeTab.value) {
        switchTab(tabs.value[index === 0 ? 1 : index - 1].id)
    }

    tabs.value.splice(index, 1)
    outputs.delete(id)
    saveTabs()
}

const startRename = async (id: string) => {
    renamingTab.value = id
    await nextTick()
    renameInput.value?.[0]?.select()
}

const finishRename = (tab: QueryTab, value: string) => {
    tab.name = value.trim() === '' ? tab.name : value.trim().slice(0, 40)
    renamingTab.value = null
    saveTabs()
}

const formatterLanguages = {
    mariadb: 'mariadb',
    postgres: 'postgresql',
    sqlite: 'sqlite',
} as const

const formatSql = async () => {
    if (sql.value.trim() === '') {
        return
    }

    try {
        const { format } = await import('sql-formatter')
        saveDraft(format(sql.value, {
            language: formatterLanguages[engineOf(connection)],
            keywordCase: 'upper',
            tabWidth: 4,
        }))
        error.value = null
    } catch (failure) {
        error.value = `The SQL could not be formatted: ${(failure as Error).message}`
    }
}

const editing = ref<{
    result: number
    row: number
    column: string
    value: string
} | null>(null)
const savingCell = ref(false)

const editableValue = (value: CellValue): boolean => value === null || typeof value === 'string'
    || typeof value === 'number' || typeof value === 'boolean'

const canEdit = (result: QueryResult, value: CellValue): boolean => props.writable
    && result.editable !== undefined && editableValue(value)

const startCellEdit = async (resultIndex: number, rowIndex: number, column: string) => {
    const result = results.value[resultIndex]
    const value = result.rows[rowIndex][column]

    if (! canEdit(result, value)) {
        return
    }

    editing.value = {
        result: resultIndex,
        row: rowIndex,
        column,
        value: value === null ? '' : String(value),
    }
    await nextTick()
    const input = document.querySelector<HTMLInputElement>('.cell-editor input')
    input?.focus()
    input?.select()
}

const saveCell = async (value: string | null) => {
    const target = editing.value

    if (target === null || savingCell.value) {
        return
    }

    const result = results.value[target.result]
    const row = result.rows[target.row]
    const original = row[target.column]
    const editable = result.editable

    if (editable === undefined || value === (original === null ? null : String(original))) {
        editing.value = null

        return
    }

    savingCell.value = true

    try {
        await post(`${root}/tables/${encodeURIComponent(editable.table)}/mutate`, {
            action: 'update',
            key: Object.fromEntries(editable.primaryKey.map((column) => [column, row[column]])),
            values: {
                [target.column]: value,
            },
            expected: {
                [target.column]: original === null ? null : String(original),
            },
        })
        row[target.column] = value
        editing.value = null
        error.value = null
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        savingCell.value = false
    }
}

const loadHistory = async () => {
    const query = new URLSearchParams({
        search: search.value,
        favorites: favorites.value ? '1' : '0',
    })
    history.value = await get<HistoryEntry[]>(`${root}/history?${query.toString()}`)
}

const run = async () => {
    busy.value = true
    error.value = null
    panel.value = 'results'

    try {
        const response = await withConfirmation((confirmation) => post<QueryResult[]>(`${root}/query`, {
            sql: sql.value,
            ...confirmation,
        }))

        if (response !== null) {
            results.value = response
            charted.value = new Set()
            editing.value = null
        }

        await loadHistory()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const advise = async (analyze: boolean) => {
    busy.value = true
    error.value = null
    panel.value = 'advisor'

    try {
        reportSql.value = sql.value
        report.value = await post<AdvisorReport>(`${root}/advisor`, {
            sql: sql.value,
            analyze,
        })
    } catch (failure) {
        error.value = (failure as Error).message
        report.value = null
    } finally {
        busy.value = false
    }
}

const openAi = () => {
    panel.value = 'ai'
    aiOpened.value++
}

const toggleFavorite = async (entry: HistoryEntry) => {
    await post(`/api/c/${encodeURIComponent(connection)}/history/${entry.id}/favorite`, {
        favorite: ! entry.favorite,
    })
    await loadHistory()
}

const exportResult = async (format: string) => {
    const response = await fetch(`${root}/query/export?format=${format}`, {
        method: 'POST',
        headers: {
            'x-strata': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            sql: sql.value,
        }),
    })

    if (! response.ok) {
        error.value = ((await response.json()) as {
            error: string
        }).error

        return
    }

    const link = document.createElement('a')
    link.href = URL.createObjectURL(await response.blob())
    link.download = `result.${format}`
    link.click()
    URL.revokeObjectURL(link.href)
}

onMounted(async () => {
    const incoming = stored(incomingDraftKey(connection, database))

    if (incoming !== null) {
        store(incomingDraftKey(connection, database), null)

        if (sql.value.trim() === '') {
            saveDraft(incoming)
        } else if (! tabs.value.some((tab) => tab.sql === incoming)) {
            addTab(incoming)
        } else {
            switchTab(tabs.value.find((tab) => tab.sql === incoming)?.id ?? activeTab.value)
        }
    }

    const relations = await get<Relations>(`${root}/relations`)
    schema.value = Object.fromEntries(relations.tables.map((table) => [table.name, table.columns]))
    await loadHistory()
})
</script>

<template>
    <div class="page query-page">
        <div class="query-main">
            <div class="card editor-card">
                <div class="tab-bar" role="tablist" aria-label="Queries">
                    <div
                        v-for="tab in tabs"
                        :key="tab.id"
                        class="query-tab"
                        :class="{ active: tab.id === activeTab }"
                        role="tab"
                        :aria-selected="tab.id === activeTab"
                    >
                        <input
                            v-if="renamingTab === tab.id"
                            ref="renameInput"
                            class="tab-name-input"
                            :value="tab.name"
                            aria-label="Name of the query"
                            @keydown.enter="finishRename(tab, ($event.target as HTMLInputElement).value)"
                            @keydown.esc="renamingTab = null"
                            @blur="finishRename(tab, ($event.target as HTMLInputElement).value)"
                        >
                        <button
                            v-else
                            class="tab-name"
                            :title="tab.sql.slice(0, 200) || 'Empty query'"
                            @click="switchTab(tab.id)"
                            @dblclick="startRename(tab.id)"
                        >
                            <SquareTerminal class="icon-sm" />{{ tab.name }}
                        </button>
                        <button
                            class="tab-close"
                            :title="tabs.length === 1 ? 'Clear the query' : 'Close'"
                            @click="closeTab(tab.id)"
                        >
                            <X class="icon-sm" />
                        </button>
                    </div>
                    <button class="tab-add" title="New query" @click="addTab()"><Plus class="icon-sm" /></button>
                    <span class="spacer" />
                    <span class="faint small keys">
                        <span class="kbd">⌘</span> <span class="kbd">↵</span> run ·
                        <span class="kbd">⇧</span> <span class="kbd">⌥</span> <span class="kbd">F</span> format
                    </span>
                </div>
                <SqlEditor
                    :key="activeTab"
                    :model-value="sql"
                    :schema="schema"
                    @update:model-value="saveDraft"
                    @run="run"
                    @format="formatSql"
                />
                <div class="editor-actions">
                    <button
                        class="btn primary"
                        :disabled="busy || sql.trim() === ''"
                        @click="run"
                    >
                        <Play class="icon-sm" />Run
                    </button>
                    <button
                        class="btn"
                        :disabled="busy || sql.trim() === ''"
                        @click="advise(false)"
                    >
                        <Sparkles class="icon-sm" />Advise
                    </button>
                    <button
                        class="btn"
                        :disabled="busy || sql.trim() === ''"
                        title="Runs the SELECT once to measure it"
                        @click="advise(true)"
                    >
                        <Gauge class="icon-sm" />Advise and measure
                    </button>
                    <button
                        class="btn"
                        :disabled="sql.trim() === ''"
                        title="Describes the query, its tables and plan for an AI"
                        @click="openAi"
                    >
                        <Bot class="icon-sm" />Ask AI
                    </button>
                    <button
                        class="btn ghost"
                        :disabled="sql.trim() === ''"
                        title="Format the SQL (⇧⌥F)"
                        @click="formatSql"
                    >
                        <WandSparkles class="icon-sm" />Format
                    </button>
                    <span class="spacer" />
                    <div class="export">
                        <Download class="icon-sm faint" />
                        <button @click="exportResult('csv')">CSV</button>
                        <button @click="exportResult('json')">JSON</button>
                        <button @click="exportResult('sql')">SQL</button>
                    </div>
                </div>
            </div>
            <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

            <div v-if="results.length > 0 || report || panel === 'ai'" class="segmented">
                <button :class="{ active: panel === 'results' }" @click="panel = 'results'">Results</button>
                <button :class="{ active: panel === 'advisor' }" :disabled="! report" @click="panel = 'advisor'">
                    Advisor
                </button>
                <button :class="{ active: panel === 'ai' }" @click="panel = 'ai'">AI</button>
            </div>

            <template v-if="panel === 'results'">
                <div v-for="(result, index) in results" :key="index" class="card">
                    <div class="card-head result-head">
                        <code class="statement">{{ result.statement }}</code>
                        <span class="spacer" />
                        <span v-if="result.error" class="badge error">Error</span>
                        <span v-else-if="result.affectedRows !== null" class="badge success">
                            {{ count(result.affectedRows) }} affected
                        </span>
                        <span v-else-if="result.columns.length > 0" class="badge accent">
                            {{ count(result.rowCount) }} rows
                        </span>
                        <span v-if="result.truncated" class="badge warning">first {{ result.rows.length }} shown</span>
                        <span
                            v-if="result.editable && props.writable && ! charted.has(index)"
                            class="badge editable nowrap"
                            :title="`Double-click a cell to change it in ${result.editable.table}`"
                        >
                            <PenLine class="icon-xs" />Editable
                        </span>
                        <span class="faint small nowrap">{{ result.durationMs }} ms</span>
                        <div v-if="! result.error && chartable(result)" class="segmented view-switch">
                            <button :class="{ active: ! charted.has(index) }" @click="showChart(index, false)">
                                <Table2 class="icon-sm" />Table
                            </button>
                            <button :class="{ active: charted.has(index) }" @click="showChart(index, true)">
                                <ChartColumn class="icon-sm" />Chart
                            </button>
                        </div>
                    </div>
                    <div v-if="result.error" class="card-body"><div class="callout error">{{ result.error }}</div></div>
                    <ResultChart
                        v-else-if="charted.has(index)"
                        :columns="result.columns"
                        :rows="result.rows"
                    />
                    <div v-else-if="result.columns.length > 0" class="table-scroll">
                        <table class="data-table cells">
                            <thead>
                                <tr>
                                    <th
                                        v-for="column in result.columns"
                                        :key="column"
                                        :class="{ num: numericColumns(result).has(column) }"
                                    >
                                        {{ column }}
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(row, rowIndex) in result.rows" :key="rowIndex">
                                    <td
                                        v-for="column in result.columns"
                                        :key="column"
                                        :class="[
                                            resultCellClass(result, column, row[column]),
                                            { 'can-edit': canEdit(result, row[column]) },
                                        ]"
                                        @dblclick="startCellEdit(index, rowIndex, column)"
                                    >
                                        <span
                                            v-if="editing?.result === index && editing.row === rowIndex
                                                && editing.column === column"
                                            class="cell-editor"
                                        >
                                            <input
                                                v-model="editing.value"
                                                class="input mono"
                                                :disabled="savingCell"
                                                :aria-label="`New value of ${column}`"
                                                @keydown.enter.prevent="saveCell(editing.value)"
                                                @keydown.esc="editing = null"
                                            >
                                            <button
                                                class="btn ghost null-button"
                                                title="Set NULL"
                                                :disabled="savingCell"
                                                @mousedown.prevent
                                                @click="saveCell(null)"
                                            >
                                                NULL
                                            </button>
                                        </span>
                                        <template v-else>{{ cell(row[column]) }}</template>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
                <div v-if="results.length === 0 && ! error" class="card empty-state">
                    <span class="empty-icon"><SquareTerminal class="icon" /></span>
                    <h3>Run a query</h3>
                    <p>
                        Reads run {{ readMode }}. Changes ask for confirmation first; destructive ones need the database
                        name.
                    </p>
                </div>
            </template>
            <AiPanel
                v-show="panel === 'ai'"
                :sql="sql"
                :root="root"
                :enabled="connectionInfo?.ai === true"
                :connection-label="connectionInfo?.label ?? connection"
                :opened="aiOpened"
                @use-sql="saveDraft"
            />
            <AdvisorPanel
                v-if="panel === 'advisor' && report"
                :report="report"
                :sql="reportSql"
                :root="root"
                :writable="writable"
            />
        </div>

        <aside class="card history">
            <div class="card-head">
                <History class="icon-sm faint" />
                <h3>History</h3>
                <span class="spacer" />
                <label class="switch small">
                    <input v-model="favorites" type="checkbox" @change="loadHistory">
                    <span class="track" />
                    <Star class="icon-sm" />
                </label>
            </div>
            <label class="search-field history-search">
                <Search class="icon-sm icon" />
                <input v-model="search" class="input" placeholder="Search history" @input="loadHistory">
            </label>
            <div class="history-list scroll">
                <div v-for="entry in history" :key="entry.id" class="history-item" :class="{ failed: entry.error }">
                    <button class="history-sql mono" :title="entry.sql" @click="saveDraft(entry.sql)">
                        {{ entry.sql.slice(0, 180) }}
                    </button>
                    <div class="history-meta">
                        <Clock class="icon-sm" />
                        {{ relativeTime(entry.createdAt) }} · {{ entry.durationMs }} ms
                        <span v-if="entry.error" class="badge error">error</span>
                        <span class="spacer" />
                        <button
                            class="star"
                            :class="{ on: entry.favorite }"
                            :title="entry.favorite ? 'Remove from favourites' : 'Add to favourites'"
                            @click="toggleFavorite(entry)"
                        >
                            <Star class="icon-sm" />
                        </button>
                    </div>
                </div>
                <p v-if="history.length === 0" class="faint small empty-history">
                    {{ favorites ? 'No favourites yet.' : 'Queries you run appear here.' }}
                </p>
            </div>
        </aside>
    </div>
</template>

<style scoped>
.query-page {
    flex-direction: row;
    align-items: flex-start;
}

.query-main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.segmented {
    align-self: flex-start;
}

.editor-card {
    overflow: hidden;
}

.tab-bar {
    display: flex;
    align-items: stretch;
    gap: 2px;
    min-height: 42px;
    padding: 6px 8px 0;
    overflow-x: auto;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
}

.query-tab {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    max-width: 220px;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: var(--radius-sm) var(--radius-sm) 0 0;
    color: var(--muted);
}

.query-tab:hover {
    background: var(--hover);
}

.query-tab.active {
    margin-bottom: -1px;
    border-color: var(--border);
    background: var(--surface);
    color: var(--text);
}

.tab-name {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 6px 4px 6px 10px;
    overflow: hidden;
    border: none;
    background: transparent;
    color: inherit;
    font-size: 13px;
    font-weight: 550;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tab-name-input {
    width: 130px;
    margin: 4px 0 4px 6px;
    padding: 2px 6px;
    border: 1px solid var(--accent);
    border-radius: 5px;
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
}

.tab-close,
.tab-add {
    display: grid;
    place-items: center;
    padding: 4px;
    margin-right: 4px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--faint);
}

.tab-close:hover,
.tab-add:hover {
    background: var(--hover);
    color: var(--text);
}

.tab-add {
    align-self: center;
    margin-left: 2px;
}

.keys {
    align-self: center;
    padding: 0 4px;
    white-space: nowrap;
}

.badge.editable {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.badge .icon-xs {
    width: 12px;
    height: 12px;
    margin-right: 3px;
}

td.can-edit {
    cursor: cell;
}

.cell-editor {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 180px;
}

.cell-editor .input {
    flex: 1;
    min-width: 0;
    height: 28px;
    padding: 0 8px;
    font-size: 12.5px;
}

.null-button {
    height: 28px;
    padding: 0 6px;
    font-size: 11px;
    font-weight: 650;
}

.editor-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border-top: 1px solid var(--border);
    background: var(--surface-2);
}

.export {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 32px;
    padding: 0 6px 0 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
}

.export button {
    padding: 3px 6px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--accent-text);
    font-size: 12.5px;
    font-weight: 600;
}

.export button:hover {
    background: var(--hover);
}

.small {
    font-size: 12px;
}

.result-head {
    gap: 8px;
}

.statement {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-2);
}

.history {
    display: flex;
    flex-direction: column;
    width: 320px;
    flex-shrink: 0;
    max-height: calc(100vh - 190px);
    position: sticky;
    top: 20px;
}

.history-search {
    margin: 10px 12px 4px;
}

.history-list {
    padding: 4px 6px 8px;
}

.history-item {
    padding: 8px;
    border-radius: var(--radius-sm);
}

.history-item:hover {
    background: var(--hover);
}

.history-sql {
    display: -webkit-box;
    width: 100%;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
    text-align: left;
    overflow: hidden;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    word-break: break-word;
}

.history-item.failed .history-sql {
    color: var(--error-text);
}

.history-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 4px;
    color: var(--faint);
    font-size: 11.5px;
}

.star {
    display: grid;
    place-items: center;
    padding: 2px;
    border: none;
    background: transparent;
    color: var(--faint);
}

.star.on {
    color: var(--warning);
}

.star.on .icon-sm {
    fill: currentColor;
}

.empty-history {
    padding: 8px;
    margin: 0;
}

@media (max-width: 1200px) {
    .query-page {
        flex-direction: column;
        align-items: stretch;
    }

    .history {
        width: 100%;
        max-height: 360px;
        position: static;
    }

    .keys {
        display: none;
    }
}
.nowrap {
    white-space: nowrap;
}
</style>
