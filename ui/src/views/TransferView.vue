<script setup lang="ts">
import { ChevronDown, CircleCheck, CircleAlert, FileDown, FileUp, Lock, ServerCog, Sheet } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
    base,
    get,
    post,
    pullDatabase,
    uploadFile,
    uploadSql,
    type ImportProgress,
    type ImportResult,
    type TableSummary,
} from '../api'
import AnonymizeReport from '../components/AnonymizeReport.vue'
import { askConfirmation } from '../confirm'
import { bytes } from '../format'
import { engineOf, featuresOf, loadDatabases, state } from '../state'

const props = defineProps<{
    writable: boolean
}>()

const route = useRoute()
const connection = String(route.params.connection)
const database = String(route.params.database)
const root = base(connection, database)
const compression = ref('gzip')
const sqlFile = ref<File | null>(null)
const csvFile = ref<File | null>(null)
const csvTable = ref('')
const everything = ref<TableSummary[]>([])
const tables = computed(() => everything.value.filter((table) => table.type === 'table'))
const content = ref<'all' | 'structure' | 'data'>('all')
const someTables = ref(false)
const picked = ref<Set<string>>(new Set())
const tableFilter = ref('')
const listedTables = computed(() => everything.value.filter((table) => table.type !== 'sequence'
    && table.name.toLowerCase().includes(tableFilter.value.trim().toLowerCase())))
const exportHref = computed(() => {
    const query = new URLSearchParams({
        compression: compression.value,
        content: content.value,
    })

    if (someTables.value) {
        for (const name of picked.value) {
            query.append('table', name)
        }
    }

    return `${root}/export?${query.toString()}`
})
const exportDescription = computed(() => {
    const scope = content.value === 'structure'
        ? 'CREATE statements without rows'
        : content.value === 'data' ? 'INSERT statements only, for tables that already exist' : 'Structure and rows'

    return someTables.value
        ? `${scope} of ${picked.value.size} ${picked.value.size === 1 ? 'table' : 'tables'}.`
        : `${scope} of the whole database${content.value === 'data' ? '' : ', with routines, triggers and events'}.`
})

const pickTable = (name: string) => {
    const next = new Set(picked.value)

    if (! next.delete(name)) {
        next.add(name)
    }

    picked.value = next
}

const pickShown = (wanted: boolean) => {
    const next = new Set(picked.value)

    for (const table of listedTables.value) {
        if (wanted) {
            next.add(table.name)
        } else {
            next.delete(table.name)
        }
    }

    picked.value = next
}

const message = ref<string | null>(null)
const error = ref<string | null>(null)
const busy = ref(false)
const saveState = ref(true)
const anonymize = ref(false)
const anonymizedState = ref(true)
const rulesFile = ref<File | null>(null)
const anonymized = ref<ImportResult | null>(null)
const canAnonymize = computed(() => featuresOf(connection).anonymize)
const uploaded = ref(0)
const progress = ref<ImportProgress | null>(null)
const done = computed(() => progress.value?.bytes ?? uploaded.value)

const pullSources = computed(() => state.connections.filter((item) => item.engine === engineOf(connection)))
const pullSource = ref('')
const pullFrom = ref('')
const pullSaveState = ref(true)
const pullAnonymize = ref(false)
const pullAnonymizedState = ref(true)
const pulling = ref(false)
const pullProgress = ref<ImportProgress | null>(null)
const pullDatabases = computed(() => (state.databases[pullSource.value] ?? [])
    .filter((item) => ! item.system && ! (pullSource.value === connection && item.name === database)))
const pullSummary = computed(() => pullDatabases.value.find((item) => item.name === pullFrom.value) ?? null)
const pullLabel = computed(() => state.connections.find((item) => item.id === pullSource.value)?.label ?? '')

watch(pullSource, async (source) => {
    pullFrom.value = ''

    if (source !== '') {
        await loadDatabases(source)
    }
})

const pull = async () => {
    if (pullSummary.value === null) {
        return
    }

    const from = pullSummary.value
    const answer = await askConfirmation({
        title: `Replace ${database} with ${from.name}?`,
        message: `Everything in ${database} is deleted and replaced by a copy of ${from.name} from `
            + `${pullLabel.value} (${from.tables} tables, ${bytes(from.sizeBytes)}).`
            + (pullSaveState.value ? ' The current state is saved first, so you can restore it.' : '')
            + (canAnonymize.value && pullAnonymize.value
                ? ' Personal data is replaced in a hidden working database before the tables move here.'
                : ''),
        action: 'Replace',
        expected: database,
    })

    if (answer === null) {
        return
    }

    pulling.value = true
    busy.value = true
    error.value = null
    message.value = null
    pullProgress.value = null
    anonymized.value = null

    try {
        const result = await pullDatabase(connection, database, {
            source: pullSource.value,
            sourceDatabase: from.name,
            saveState: pullSaveState.value,
            anonymize: canAnonymize.value && pullAnonymize.value,
            anonymizedState: pullAnonymizedState.value,
            onProgress: (value) => {
                pullProgress.value = value
            },
        })
        message.value = `Copied ${from.name} from ${pullLabel.value}: ${result.tables} tables, `
            + `${bytes(result.bytes)} in ${(result.durationMs / 1000).toFixed(1)} s.`
            + (pullSaveState.value ? ' The previous state is in States.' : '')
        anonymized.value = result.anonymized === undefined ? null : result
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        pulling.value = false
        busy.value = false
    }
}

const pick = (event: Event): File | null => (event.target as HTMLInputElement).files?.[0] ?? null

const importSql = async () => {
    if (sqlFile.value === null) {
        return
    }

    const answer = await askConfirmation({
        title: `Import ${sqlFile.value.name}?`,
        message: `Every statement of the file (${bytes(sqlFile.value.size)}) runs in ${database}.`
            + (saveState.value ? ' The current state is saved first, so you can restore it.' : '')
            + (anonymize.value
                ? ' The file is imported into a hidden working database first; personal data is replaced there '
                    + 'and only then the tables move to this database.'
                : ''),
        action: 'Import',
        expected: database,
    })

    if (answer === null) {
        return
    }

    busy.value = true
    error.value = null
    message.value = null

    uploaded.value = 0
    progress.value = null
    anonymized.value = null

    try {
        const result = await uploadSql(connection, database, sqlFile.value, {
            saveState: saveState.value,
            anonymize: canAnonymize.value && anonymize.value,
            rulesFile: rulesFile.value,
            anonymizedState: anonymizedState.value,
            onUpload: (loaded) => {
                uploaded.value = loaded
            },
            onProgress: (value) => {
                progress.value = value
            },
        })
        message.value = `Imported ${bytes(result.bytes)} (${result.tables} tables) in `
            + `${(result.durationMs / 1000).toFixed(1)} s.${saveState.value ? ' The previous state is in States.' : ''}`
        anonymized.value = result.anonymized === undefined ? null : result
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const importCsv = async () => {
    if (csvFile.value === null || csvTable.value === '') {
        return
    }

    const answer = await askConfirmation({
        title: `Insert rows into ${csvTable.value}?`,
        message: `The rows of ${csvFile.value.name} are inserted in one transaction. The first line must name the `
            + 'columns.',
        action: 'Insert rows',
    })

    if (answer === null) {
        return
    }

    busy.value = true
    error.value = null
    message.value = null

    try {
        const result = await post<{
            inserted: number
        }>(
            `${root}/tables/${encodeURIComponent(csvTable.value)}/import-csv?confirmed=1`,
            undefined,
            {
                'x-strata-upload': await uploadFile(csvFile.value, () => undefined),
            },
        )
        message.value = `Inserted ${result.inserted} rows into ${csvTable.value}.`
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

onMounted(async () => {
    everything.value = await get<TableSummary[]>(`${root}/tables`)
})
</script>

<template>
    <div class="page">
        <div v-if="message" class="callout success">
            <CircleCheck class="icon" />
            <div class="result">
                <span>{{ message }}</span>
            </div>
        </div>
        <section v-if="anonymized?.anonymized" class="card report-card">
            <AnonymizeReport
                :report="anonymized.anonymized"
                :database="database"
                :state-saved="anonymized.stateSaved ?? null"
                :state-error="anonymized.stateError ?? null"
            />
        </section>
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <div class="grid">
            <section class="card panel">
                <span class="panel-icon"><FileDown class="icon" /></span>
                <h3>Export the database</h3>
                <p class="muted">{{ exportDescription }} Made in one transaction.</p>
                <div class="segmented content" role="group" aria-label="What to export">
                    <button :class="{ active: content === 'all' }" @click="content = 'all'">Everything</button>
                    <button :class="{ active: content === 'structure' }" @click="content = 'structure'">
                        Structure
                    </button>
                    <button :class="{ active: content === 'data' }" @click="content = 'data'">Data</button>
                </div>
                <label class="switch">
                    <input v-model="someTables" type="checkbox">
                    <span class="track" />
                    Only some tables
                </label>
                <div v-if="someTables" class="picker">
                    <div class="picker-head">
                        <input
                            v-model="tableFilter"
                            class="input"
                            placeholder="Filter tables"
                            aria-label="Filter tables"
                        >
                        <button class="btn ghost" @click="pickShown(true)">All</button>
                        <button class="btn ghost" @click="pickShown(false)">None</button>
                    </div>
                    <ul class="picker-list">
                        <li v-for="table in listedTables" :key="table.name">
                            <label class="check">
                                <input
                                    type="checkbox"
                                    :checked="picked.has(table.name)"
                                    @change="pickTable(table.name)"
                                >
                                <span class="mono">{{ table.name }}</span>
                                <span v-if="table.type === 'view'" class="badge">view</span>
                                <span class="spacer" />
                                <span class="faint">{{ bytes(table.sizeBytes) }}</span>
                            </label>
                        </li>
                        <li v-if="listedTables.length === 0" class="faint empty">No table matches.</li>
                    </ul>
                </div>
                <div class="toolbar">
                    <span class="select">
                        <select v-model="compression">
                            <option value="gzip">gzip · .sql.gz</option>
                            <option value="zstd">zstd · .sql.zst</option>
                            <option value="none">plain · .sql</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <a
                        :href="exportHref"
                        class="btn primary"
                        :class="{ disabled: someTables && picked.size === 0 }"
                        :aria-disabled="someTables && picked.size === 0"
                        @click="someTables && picked.size === 0 && $event.preventDefault()"
                    >
                        Download
                    </a>
                </div>
                <p class="faint small">Tables and query results export as CSV, JSON or SQL from their own pages.</p>
            </section>

            <section class="card panel">
                <span class="panel-icon"><FileUp class="icon" /></span>
                <h3>Import an SQL file</h3>
                <p class="muted">Runs every statement of the file in {{ database }}. gzip and zstd are detected.</p>
                <div
                    v-if="! props.writable"
                    class="callout"
                >
                    <Lock class="icon" />{{ database }} is read-only for Strata.
                </div>
                <template v-else>
                    <label class="file">
                        <input type="file" accept=".sql,.gz,.zst" @change="sqlFile = pick($event)">
                        <span v-if="sqlFile">{{ sqlFile.name }} · {{ bytes(sqlFile.size) }}</span>
                        <span v-else>Choose a .sql, .sql.gz or .sql.zst file</span>
                    </label>
                    <label class="switch">
                        <input v-model="saveState" type="checkbox">
                        <span class="track" />
                        Save the current state first
                    </label>
                    <label v-if="canAnonymize" class="switch">
                        <input v-model="anonymize" type="checkbox">
                        <span class="track" />
                        Replace personal data before it is stored
                    </label>
                    <template v-if="canAnonymize && anonymize">
                        <label class="file">
                            <input type="file" accept=".yaml,.yml" @change="rulesFile = pick($event)">
                            <span v-if="rulesFile">Rules: {{ rulesFile.name }}</span>
                            <span v-else>Rules file (optional, strata-anonymize.yaml)</span>
                        </label>
                        <label class="switch">
                            <input v-model="anonymizedState" type="checkbox">
                            <span class="track" />
                            Save the result as a state
                        </label>
                        <p class="faint small">
                            Columns recognised by name or by their data (e-mails, names, phones, addresses, company
                            and VAT IDs, bank accounts, passwords, tokens) get made-up values; a rules file decides
                            first. The report lists what was replaced and what looks personal but stayed.
                        </p>
                    </template>
                    <div v-if="busy && sqlFile" class="import-progress">
                        <div class="progress">
                            <span
                                :style="{ width: `${Math.min(100, (done / Math.max(sqlFile.size, 1)) * 100)}%` }"
                            />
                        </div>
                        <span class="muted small">
                            <template v-if="progress?.anonymizing">Anonymizing personal data…</template>
                            <template v-else-if="progress === null">
                                Uploading {{ bytes(uploaded) }} of {{ bytes(sqlFile.size) }}
                            </template>
                            <template v-else-if="progress.bytes === 0 && saveState">Saving the current state…</template>
                            <template v-else>
                                Importing {{ bytes(progress.bytes) }} of {{ bytes(sqlFile.size) }}
                            </template>
                            <template
                                v-if="progress?.table"
                            >
                                · table <code>{{ progress.table }}</code> ({{ progress.tables }})
                            </template>
                        </span>
                    </div>
                    <div class="toolbar">
                        <button
                            class="btn primary"
                            :disabled="busy || sqlFile === null"
                            @click="importSql"
                        >
                            Import
                        </button>
                    </div>
                </template>
            </section>

            <section class="card panel">
                <span class="panel-icon"><ServerCog class="icon" /></span>
                <h3>Copy from another server</h3>
                <p class="muted">
                    Replace {{ database }} with a database from another connection, for example staging, in one step.
                    Nothing is stored in between.
                </p>
                <div
                    v-if="! props.writable"
                    class="callout"
                >
                    <Lock class="icon" />{{ database }} is read-only for Strata.
                </div>
                <template v-else>
                    <span class="select">
                        <select v-model="pullSource" aria-label="Connection to copy from">
                            <option value="" disabled>Choose a connection</option>
                            <option v-for="item in pullSources" :key="item.id" :value="item.id">
                                {{ item.label }}{{ item.id === connection ? ' (this one)' : '' }}
                            </option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <span class="select">
                        <select v-model="pullFrom" :disabled="pullSource === ''" aria-label="Database to copy">
                            <option value="" disabled>Choose a database</option>
                            <option v-for="item in pullDatabases" :key="item.name" :value="item.name">
                                {{ item.name }} · {{ item.tables }} tables · {{ bytes(item.sizeBytes) }}
                            </option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <label class="switch">
                        <input v-model="pullSaveState" type="checkbox">
                        <span class="track" />
                        Save the current state first
                    </label>
                    <label v-if="canAnonymize" class="switch">
                        <input v-model="pullAnonymize" type="checkbox">
                        <span class="track" />
                        Replace personal data before it is stored
                    </label>
                    <label v-if="canAnonymize && pullAnonymize" class="switch">
                        <input v-model="pullAnonymizedState" type="checkbox">
                        <span class="track" />
                        Save the result as a state
                    </label>
                    <div v-if="pulling" class="import-progress">
                        <div class="progress">
                            <span
                                :style="{
                                    width: `${Math.min(100, ((pullProgress?.tables ?? 0)
                                        / Math.max(pullSummary?.tables ?? 1, 1)) * 100)}%`,
                                }"
                            />
                        </div>
                        <span class="muted small">
                            <template v-if="pullProgress?.anonymizing">Anonymizing personal data…</template>
                            <template v-else-if="pullProgress?.step === 'saving'">Saving the current state…</template>
                            <template v-else-if="pullProgress?.step === 'replacing'">
                                Emptying {{ database }}…
                            </template>
                            <template v-else-if="pullProgress === null">Starting…</template>
                            <template v-else>
                                Copied {{ bytes(pullProgress.bytes) }}
                                <template v-if="pullProgress.table">
                                    · table <code>{{ pullProgress.table }}</code>
                                    ({{ pullProgress.tables }} of {{ pullSummary?.tables }})
                                </template>
                            </template>
                        </span>
                    </div>
                    <div class="toolbar">
                        <button
                            class="btn primary"
                            :disabled="busy || pullSummary === null"
                            @click="pull"
                        >
                            Copy into {{ database }}
                        </button>
                    </div>
                </template>
            </section>

            <section class="card panel">
                <span class="panel-icon"><Sheet class="icon" /></span>
                <h3>Import CSV into a table</h3>
                <p class="muted">The first line names the columns. All rows go in one transaction.</p>
                <div
                    v-if="! props.writable"
                    class="callout"
                >
                    <Lock class="icon" />{{ database }} is read-only for Strata.
                </div>
                <template v-else>
                    <span class="select">
                        <select v-model="csvTable">
                            <option value="" disabled>Choose a table</option>
                            <option
                                v-for="table in tables"
                                :key="table.name"
                                :value="table.name"
                            >
                                {{ table.name }}
                            </option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <label class="file">
                        <input type="file" accept=".csv,text/csv" @change="csvFile = pick($event)">
                        <span>{{ csvFile ? `${csvFile.name} · ${bytes(csvFile.size)}` : 'Choose a .csv file' }}</span>
                    </label>
                    <div class="toolbar">
                        <button
                            class="btn primary"
                            :disabled="busy || csvFile === null || csvTable === ''"
                            @click="importCsv"
                        >
                            Import
                        </button>
                    </div>
                </template>
            </section>
        </div>
    </div>
</template>

<style scoped>
.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: 16px;
}

.panel {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    padding: 18px;
}

.panel h3 {
    font-size: 15px;
    font-weight: 650;
}

.panel p {
    margin: 0;
}

.panel .select select {
    width: 100%;
}

.panel-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.small {
    font-size: 12px;
}

.file {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 56px;
    padding: 10px 14px;
    border: 1.5px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 13px;
    cursor: pointer;
}

.file:hover {
    border-color: var(--accent);
    color: var(--text);
}

.file input {
    position: absolute;
    opacity: 0;
    width: 1px;
    height: 1px;
}
.report-card {
    padding: 16px;
}

.result {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.content {
    align-self: stretch;
}

.content button {
    flex: 1;
    justify-content: center;
}

.picker {
    display: flex;
    flex-direction: column;
    width: 100%;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
}

.picker-head {
    display: flex;
    gap: 4px;
    padding: 6px;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
}

.picker-head .input {
    flex: 1;
    min-width: 0;
}

.picker-list {
    max-height: 220px;
    margin: 0;
    padding: 4px 0;
    overflow: auto;
    list-style: none;
}

.picker-list .check {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    font-size: 13px;
    cursor: pointer;
}

.picker-list .check:hover {
    background: var(--hover);
}

.picker-list .mono {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.picker-list .empty {
    padding: 8px 10px;
    font-size: 13px;
}

.btn.disabled {
    opacity: 0.5;
    pointer-events: none;
}

.import-progress {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
}
</style>
