<script setup lang="ts">
import {
    ChevronDown,
    CircleAlert,
    Copy,
    FileUp,
    FlaskConical,
    FolderUp,
    Info,
    ShieldCheck,
    TriangleAlert,
    X,
} from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { base, post } from '../api'
import MigrationTrial from '../components/MigrationTrial.vue'
import SqlEditor from '../components/SqlEditor.vue'

type Severity = 'error' | 'warning' | 'info'

type Effect = 'none' | 'instant' | 'in-place' | 'rebuild' | 'blocking'

type Finding = {
    rule: string
    severity: Severity
    title: string
    detail: string
    safer: string | null
}

type Statement = {
    file: string | null
    line: number
    sql: string
    table: string | null
    tableBytes: number | null
    tableRows: number | null
    effect: Effect
    algorithm: string | null
    lock: string | null
    estimateSeconds: number | null
    operations: Array<{
        kind: string
        clause: string
    }>
    findings: Finding[]
}

type Report = {
    target: {
        label: string
        source: 'server' | 'given'
    }
    database: string | null
    statements: Statement[]
    counts: Record<Severity, number>
}

type Source = {
    file: string | null
    sql: string
}

const route = useRoute()
const connection = computed(() => String(route.params.connection))
const database = computed(() => String(route.params.database))
const draftKey = computed(() => `strata.migration.${connection.value}.${database.value}`)
const sql = ref(window.localStorage.getItem(draftKey.value) ?? '')
const files = ref<Source[]>([])
const server = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const report = ref<Report | null>(null)
const showQuiet = ref(false)
const copied = ref<string | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const folderInput = ref<HTMLInputElement | null>(null)
const trial = ref<InstanceType<typeof MigrationTrial> | null>(null)

const servers = ['mariadb:10.6', 'mariadb:10.11', 'mariadb:11.4', 'mariadb:11.8', 'mysql:8.0', 'mysql:8.4']

const effects: Record<Effect, {
    label: string
    class: string
    hint: string
}> = {
    'none': {
        label: 'No schema change',
        class: '',
        hint: '',
    },
    'instant': {
        label: 'Instant',
        class: 'success',
        hint: 'Only the table definition changes',
    },
    'in-place': {
        label: 'In place',
        class: 'info',
        hint: 'Works in place without a rebuild; writes go on',
    },
    'rebuild': {
        label: 'Rebuild',
        class: 'warning',
        hint: 'Rebuilds the table in place; writes go on',
    },
    'blocking': {
        label: 'Blocks writes',
        class: 'error',
        hint: 'Copies the table or locks it; writes wait until it finishes',
    },
}

const sources = computed((): Source[] => [
    ...files.value,
    ...sql.value.trim() === '' ? [] : [{
        file: files.value.length === 0 ? null : 'pasted',
        sql: sql.value,
    }],
])

const visible = computed(() => (report.value?.statements ?? []).filter((statement) => showQuiet.value
    || statement.effect !== 'none' || statement.findings.length > 0))

const quiet = computed(() => (report.value?.statements.length ?? 0) - visible.value.length)

const saveDraft = (value: string) => {
    sql.value = value
    window.localStorage.setItem(draftKey.value, value)
}

const byName = (a: Source, b: Source): number => (a.file ?? '').localeCompare(b.file ?? '', 'en', {
    numeric: true,
})

const pick = async (event: Event) => {
    const input = event.target as HTMLInputElement
    const picked = [...input.files ?? []].filter((file) => file.name.toLowerCase().endsWith('.sql'))
    const read = await Promise.all(picked.map(async (file) => ({
        file: file.webkitRelativePath || file.name,
        sql: await file.text(),
    })))
    files.value = [...files.value.filter((item) => ! read.some((other) => other.file === item.file)), ...read]
        .sort(byName)
    input.value = ''

    if (picked.length === 0) {
        error.value = 'Pick .sql files, or a folder that contains them'
    }
}

const removeFile = (file: string | null) => {
    files.value = files.value.filter((item) => item.file !== file)
}

const check = async () => {
    busy.value = true
    error.value = null

    try {
        report.value = await post<Report>(`${base(connection.value, database.value)}/migration-check`, {
            sources: sources.value,
            server: server.value,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const tryMigration = () => {
    const sql = sources.value.map((source) => `${source.sql.trim().replace(/;\s*$/, '')};`).join('\n')

    void trial.value?.start(sql, report.value?.statements.length ?? null)
}

const size = (statement: Statement): string => {
    if (statement.tableBytes === null) {
        return ''
    }

    const megabytes = statement.tableBytes / 1024 / 1024
    const rows = statement.tableRows === null ? '' : `${statement.tableRows.toLocaleString('en')} rows · `

    return `${rows}${megabytes >= 1024 ? `${(megabytes / 1024).toFixed(1)} GB` : `${megabytes.toFixed(megabytes < 10
        ? 1
        : 0)} MB`}`
}

const duration = (seconds: number | null): string => {
    if (seconds === null || seconds < 1) {
        return ''
    }

    return seconds < 90 ? `~${Math.round(seconds)} s` : seconds < 5400 ? `~${Math.round(seconds / 60)} min`
        : `~${(seconds / 3600).toFixed(1)} h`
}

const copy = async (text: string) => {
    await navigator.clipboard.writeText(text)
    copied.value = text
    setTimeout(() => {
        copied.value = null
    }, 1500)
}

const severityIcon = (severity: Severity) => severity === 'error'
    ? CircleAlert
    : severity === 'warning' ? TriangleAlert : Info
</script>

<template>
    <div class="page">
        <div class="card">
            <div class="card-head">
                <ShieldCheck class="icon-sm faint" />
                <h3>Migration check</h3>
                <span class="spacer" />
                <span class="select">
                    <select v-model="server" aria-label="Server to check for">
                        <option value="">Connected server</option>
                        <option v-for="item in servers" :key="item" :value="item">{{ item }}</option>
                    </select>
                    <ChevronDown class="icon-sm chevron" />
                </span>
            </div>
            <p class="intro">
                Paste a migration or open its SQL files. Strata tells you for every statement whether it is instant,
                rebuilds the table or copies it and blocks writes, on this server and with the real size of the
                tables of {{ database }}, and what to write instead.
            </p>
            <SqlEditor
                :model-value="sql"
                :schema="{}"
                hint="ALTER TABLE orders ADD COLUMN channel VARCHAR(20) NULL; — press ⌘↵ to check"
                @update:model-value="saveDraft"
                @run="check"
            />
            <div v-if="files.length > 0" class="files">
                <span v-for="item in files" :key="item.file ?? ''" class="file">
                    <span class="file-name" :title="item.file ?? ''">{{ item.file }}</span>
                    <button class="file-remove" :aria-label="`Remove ${item.file}`" @click="removeFile(item.file)">
                        <X class="icon-xs" />
                    </button>
                </span>
            </div>
            <div class="actions">
                <button class="btn primary" :disabled="busy || sources.length === 0" @click="check">
                    <ShieldCheck class="icon-sm" />{{ busy ? 'Checking…' : 'Check' }}
                </button>
                <button
                    class="btn"
                    :disabled="busy || sources.length === 0 || trial?.busy"
                    title="Save the state of the database, run the migration on it and undo it with one click"
                    @click="tryMigration"
                >
                    <FlaskConical class="icon-sm" />Try on {{ database }}
                </button>
                <button class="btn ghost" @click="fileInput?.click()">
                    <FileUp class="icon-sm" />Open files
                </button>
                <button class="btn ghost" @click="folderInput?.click()">
                    <FolderUp class="icon-sm" />Open folder
                </button>
                <input ref="fileInput" type="file" accept=".sql" multiple hidden @change="pick">
                <input ref="folderInput" type="file" webkitdirectory hidden @change="pick">
                <span class="faint small cli">
                    Before a push: <code>strata migration-check {{ database }} migrations/</code> exits with 1 on a
                    problem.
                </span>
            </div>
        </div>

        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>

        <MigrationTrial :key="`${connection}/${database}`" ref="trial" :connection="connection" :database="database" />

        <template v-if="report">
            <div class="summary">
                <span v-if="report.counts.error > 0" class="badge error">
                    {{ report.counts.error }} {{ report.counts.error === 1 ? 'error' : 'errors' }}
                </span>
                <span v-if="report.counts.warning > 0" class="badge warning">
                    {{ report.counts.warning }} {{ report.counts.warning === 1 ? 'warning' : 'warnings' }}
                </span>
                <span v-if="report.counts.error + report.counts.warning === 0" class="badge success">
                    Safe to run
                </span>
                <span v-if="report.counts.info > 0" class="badge">
                    {{ report.counts.info }} {{ report.counts.info === 1 ? 'note' : 'notes' }}
                </span>
                <span class="faint small">
                    {{ report.statements.length }} {{ report.statements.length === 1 ? 'statement' : 'statements' }}
                    checked for {{ report.target.label }}{{ report.target.source === 'given' ? '' : ' (connected)' }}
                </span>
                <span class="spacer" />
                <label v-if="quiet > 0 || showQuiet" class="switch small">
                    <input v-model="showQuiet" type="checkbox">
                    <span class="track" />
                    Show statements without a schema change
                </label>
            </div>

            <div v-for="statement in visible" :key="`${statement.file}:${statement.line}`" class="card statement">
                <div class="statement-head">
                    <span
                        v-if="statement.effect !== 'none'"
                        class="badge"
                        :class="effects[statement.effect].class"
                        :title="effects[statement.effect].hint"
                    >
                        {{ effects[statement.effect].label }}
                    </span>
                    <strong v-if="statement.table" class="table-name">{{ statement.table }}</strong>
                    <span v-if="size(statement)" class="faint small">{{ size(statement) }}</span>
                    <span v-if="duration(statement.estimateSeconds)" class="badge" title="Estimate">
                        {{ duration(statement.estimateSeconds) }}
                    </span>
                    <span class="spacer" />
                    <span v-if="statement.algorithm" class="faint small mono">
                        ALGORITHM={{ statement.algorithm.toUpperCase() }} · LOCK={{ statement.lock?.toUpperCase() }}
                    </span>
                    <span class="faint small location">{{ statement.file ?? 'line' }}:{{ statement.line }}</span>
                </div>
                <pre class="sql">{{ statement.sql }}</pre>
                <div v-if="statement.findings.length > 0" class="findings">
                    <div
                        v-for="(finding, index) in statement.findings"
                        :key="index"
                        class="finding"
                        :class="finding.severity"
                    >
                        <component :is="severityIcon(finding.severity)" class="icon-sm finding-icon" />
                        <div class="finding-body">
                            <div class="finding-title">
                                {{ finding.title }}
                                <code class="rule">{{ finding.rule }}</code>
                            </div>
                            <p>{{ finding.detail }}</p>
                            <div v-if="finding.safer" class="safer">
                                <pre>{{ finding.safer }}</pre>
                                <button
                                    class="btn ghost small icon-only copy"
                                    :title="copied === finding.safer ? 'Copied' : 'Copy'"
                                    :aria-label="copied === finding.safer ? 'Copied' : 'Copy'"
                                    @click="copy(finding.safer)"
                                >
                                    <Copy class="icon-sm" />
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div v-if="visible.length === 0" class="card empty-state">
                <span class="empty-icon"><ShieldCheck class="icon" /></span>
                <h3>No schema change</h3>
                <p>The migration does not change any table.</p>
            </div>
        </template>
    </div>
</template>

<style scoped>
.intro {
    margin: 0;
    padding: 12px 16px;
    max-width: 820px;
    color: var(--text-2);
}

.small {
    font-size: 12px;
}

.mono {
    font-family: var(--mono);
}

.files {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 12px 16px 0;
}

.file {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 100%;
    height: 24px;
    padding: 0 2px 0 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--subtle);
    font-size: 12px;
}

.file-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.icon-xs {
    width: 12px;
    height: 12px;
}

.file-remove {
    display: inline-flex;
    padding: 3px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--muted);
    cursor: pointer;
}

.file-remove:hover {
    background: var(--hover);
    color: var(--text);
}

.actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 14px 16px;
}

.cli {
    margin-left: auto;
}

.summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
}

.statement {
    overflow: hidden;
}

.statement-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    padding: 12px 16px 0;
}

.table-name {
    font-size: 13.5px;
}

.location {
    white-space: nowrap;
}

.sql {
    margin: 10px 16px 14px;
    padding: 10px 12px;
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface-2);
    font-family: var(--mono);
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
}

.findings {
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--border);
}

.finding {
    display: flex;
    gap: 10px;
    padding: 12px 16px;
}

.finding + .finding {
    border-top: 1px solid var(--border);
}

.finding-icon {
    flex-shrink: 0;
    margin-top: 2px;
    color: var(--muted);
}

.finding.error .finding-icon {
    color: var(--error);
}

.finding.warning .finding-icon {
    color: var(--warning);
}

.finding.info .finding-icon {
    color: var(--info-text);
}

.finding-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    flex: 1;
}

.finding-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    font-weight: 600;
}

.rule {
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--subtle);
    color: var(--muted);
    font-size: 11px;
    font-weight: 500;
}

.finding-body p {
    margin: 0;
    max-width: 900px;
    color: var(--text-2);
}

.safer {
    position: relative;
}

.safer pre {
    margin: 0;
    padding: 10px 44px 10px 12px;
    overflow-x: auto;
    border-radius: 8px;
    background: var(--subtle);
    font-family: var(--mono);
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
}

.copy {
    position: absolute;
    top: 4px;
    right: 4px;
}

@media (width <= 600px) {
    .cli {
        margin-left: 0;
        flex-basis: 100%;
    }

    .actions .btn.primary {
        flex: 1 1 100%;
        justify-content: center;
    }

    .finding {
        padding: 12px;
    }

    .sql {
        margin: 10px 12px 12px;
    }

    .statement-head {
        padding: 12px 12px 0;
    }
}
</style>
