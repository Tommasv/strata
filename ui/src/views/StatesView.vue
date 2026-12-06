<script setup lang="ts">
import {
    ArrowRight,
    ChevronDown,
    CircleAlert,
    Clock,
    Database,
    Download,
    GitBranch,
    GitCompare,
    GitCommitVertical,
    HardDrive,
    Layers,
    RotateCcw,
    Save,
    Trash2,
    Undo2,
    X,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import {
    base,
    get,
    post,
    type MigrationLog,
    type Operation,
    type RowDiff,
    type Session,
    type Snapshot,
    type SnapshotOverview,
} from '../api'
import QueryCheckPanel from '../components/QueryCheckPanel.vue'
import RowDiffPanel from '../components/RowDiffPanel.vue'
import { askConfirmation } from '../confirm'
import { bytes, count, dateTime, relativeTime } from '../format'
import { engineLabel, featuresOf, loadDatabases } from '../state'

const props = defineProps<{
    writable: boolean
}>()

type Comparison = {
    table: string
    savedRows: number | null
    currentRows: number | null
    schemaChanged: boolean
}

const route = useRoute()
const connection = String(route.params.connection)
const postgres = computed(() => engineLabel(connection) === 'PostgreSQL')
const sqlite = computed(() => engineLabel(connection) === 'SQLite')
const restoredScope = computed(() => {
    if (sqlite.value) {
        return 'The database file of'
    }

    return postgres.value ? 'The whole database' : 'All tables, views, triggers and routines of'
})
const database = String(route.params.database)
const root = base(connection, database)
const overview = ref<SnapshotOverview | null>(null)
const name = ref('')
const note = ref('')
const running = ref<Operation | null>(null)
const error = ref<string | null>(null)
type RowCounts = RowDiff['counts']

const comparison = ref<{
    subject: Snapshot
    before: Snapshot
    after: Snapshot | null
    tables: Comparison[]
    rows: Record<string, RowCounts | 'loading' | string>
} | null>(null)
const compareTarget = ref('')
let comparisonRun = 0
let timer: ReturnType<typeof setInterval> | null = null

const unfinished = computed(() => overview.value?.operations.filter((operation) => operation.state === 'interrupted'
    || operation.state === 'failed') ?? [])
const recent = computed(() => overview.value?.operations.filter((operation) => operation.state === 'rolled-back')
    .slice(0, 3) ?? [])
const cleanup = computed(() => overview.value?.snapshots.filter((snapshot) => snapshot.suggestCleanup) ?? [])
const cleanupSize = computed(() => cleanup.value.reduce((sum, item) => sum + item.sizeBytes, 0))

const migrations = ref<MigrationLog | null>(null)
const kindBadges: Record<Snapshot['kind'], {
    label: string
    class: string
}> = {
    manual: {
        label: 'manual',
        class: 'accent',
    },
    auto: {
        label: 'automatic',
        class: '',
    },
    branch: {
        label: 'branch',
        class: 'info',
    },
}
const showAllMigrations = ref(false)
const migrationLimit = 15

const localTime = (value: string): number => new Date(value.includes('T') ? value : value.replace(' ', 'T')).getTime()

const migrationRows = computed(() => {
    const states = (overview.value?.snapshots ?? [])
        .filter((snapshot) => snapshot.complete)
        .map((snapshot) => ({
            snapshot,
            time: new Date(snapshot.createdAt).getTime(),
        }))
        .sort((a, b) => b.time - a.time)
    const rows = (migrations.value?.migrations ?? []).map((migration) => {
        const time = migration.executedAt === null ? Number.NaN : localTime(migration.executedAt)

        return {
            ...migration,
            before: Number.isNaN(time) ? null : states.find((state) => state.time < time)?.snapshot ?? null,
        }
    })

    return showAllMigrations.value ? rows : rows.slice(0, migrationLimit)
})

const loadMigrations = async () => {
    try {
        migrations.value = (await get<{
            log: MigrationLog | null
        }>(`${root}/migrations`)).log
    } catch {
        migrations.value = null
    }
}

const load = async () => {
    try {
        overview.value = await get<SnapshotOverview>(`${root}/snapshots`)
        running.value = overview.value.operations.find((operation) => operation.state === 'running') ?? running.value
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const watchOperation = (operationId: string) => {
    if (timer !== null) {
        clearInterval(timer)
    }

    timer = setInterval(async () => {
        running.value = await get<Operation>(`/api/operations/${operationId}`)

        if (running.value.state !== 'running') {
            if (timer !== null) {
                clearInterval(timer)
            }

            timer = null

            if (running.value.error !== null) {
                error.value = `${running.value.kind === 'save' ? 'Saving' : 'Restoring'} failed and was rolled back: `
                    + running.value.error
            }

            running.value = null
            await load()
            await loadDatabases(connection)
        }
    }, 500)
}

const save = async () => {
    error.value = null

    try {
        const response = await post<{
            operationId: string
        }>(`${root}/snapshots`, {
            name: name.value,
            note: note.value,
        })
        name.value = ''
        note.value = ''
        watchOperation(response.operationId)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const restore = async (snapshot: Snapshot) => {
    error.value = null
    const sessions = await get<Session[]>(`${root}/sessions`)
    const others = sessions.length === 0
        ? ''
        : `\n\n${sessions.length} other connection(s) use ${database} right now `
            + `(${sessions.map((session) => `${session.user}@${session.host}`).join(', ')}). `
            + (postgres.value
                ? 'PostgreSQL restores a database only when nobody else is connected, so close them first.'
                : 'Their open transactions can block the restore.')
    const answer = await askConfirmation({
        title: `Restore "${snapshot.name}"?`,
        message: `${restoredScope.value} ${database} `
            + `${postgres.value || sqlite.value ? 'is' : 'are'} replaced by the state saved `
            + `${dateTime(snapshot.createdAt)}. The current state is saved automatically first, so you can switch `
            + `back.${others}`,
        action: 'Restore',
        expected: database,
    })

    if (answer === null) {
        return
    }

    try {
        const response = await post<{
            operationId: string
        }>(`${root}/snapshots/${snapshot.id}/restore`, {
            confirmText: answer,
        })
        watchOperation(response.operationId)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const restoreById = async (id: string) => {
    const snapshot = overview.value?.snapshots.find((item) => item.id === id)

    if (snapshot === undefined) {
        error.value = 'The state saved before the measurement no longer exists'

        return
    }

    await restore(snapshot)
}

const remove = async (snapshots: Snapshot[]) => {
    const size = bytes(snapshots.reduce((sum, item) => sum + item.sizeBytes, 0))
    const answer = await askConfirmation({
        title: snapshots.length === 1
            ? `Delete "${snapshots[0].name}"?`
            : `Delete ${snapshots.length} automatic saves?`,
        message: `This frees ${size} on the database server. Deleted states cannot be restored.`,
        action: 'Delete',
    })

    if (answer === null) {
        return
    }

    try {
        for (const snapshot of snapshots) {
            await post(`${root}/snapshots/${snapshot.id}/delete`, {
                confirmed: true,
            })
        }
    } catch (failure) {
        error.value = (failure as Error).message
    }

    await load()
}

const rowDiff = ref<RowDiff | null>(null)

const sideName = (snapshot: Snapshot | null): string => snapshot === null ? `current ${database}` : `"${snapshot.name}"`

const comparisonUrl = (table: string | null, limit: number | null = null): string => {
    const current = comparison.value as NonNullable<typeof comparison.value>
    const path = table === null ? '' : `/${encodeURIComponent(table)}`
    const query = new URLSearchParams()

    if (current.after !== null) {
        query.set('against', current.after.id)
    }

    if (limit !== null) {
        query.set('limit', String(limit))
    }

    const search = query.toString()

    return `${root}/snapshots/${current.before.id}/compare${path}${search === '' ? '' : `?${search}`}`
}

const comparable = (item: Comparison): boolean => featuresOf(connection).rowCompare && item.savedRows !== null
    && item.currentRows !== null

const rowCounts = (table: string): RowCounts | null => {
    const counted = comparison.value?.rows[table]

    return typeof counted === 'object' ? counted : null
}

const rowProblem = (table: string): string => {
    const counted = comparison.value?.rows[table]

    return typeof counted === 'string' && counted !== 'loading'
        ? counted
        : 'Rows are compared only when the table is on both sides'
}

const tableChanged = (item: Comparison): boolean => {
    const counted = rowCounts(item.table)

    return item.savedRows === null || item.currentRows === null || item.schemaChanged
        || (counted !== null && counted.added + counted.removed + counted.changed > 0)
}

const comparisonTotals = computed(() => {
    const counts = (comparison.value?.tables ?? []).map((item) => rowCounts(item.table))
        .filter((item): item is RowCounts => item !== null)

    return {
        loading: Object.values(comparison.value?.rows ?? {}).includes('loading'),
        added: counts.reduce((sum, item) => sum + item.added, 0),
        removed: counts.reduce((sum, item) => sum + item.removed, 0),
        changed: counts.reduce((sum, item) => sum + item.changed, 0),
        tables: (comparison.value?.tables ?? []).filter(tableChanged).length,
    }
})

const compareRows = async (table: string) => {
    if (comparison.value === null) {
        return
    }

    error.value = null

    try {
        rowDiff.value = await get<RowDiff>(comparisonUrl(table))
        await nextTick()
        document.querySelector('.row-diff')?.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
        })
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const loadComparison = async (subject: Snapshot, before: Snapshot, after: Snapshot | null) => {
    const run = ++comparisonRun
    rowDiff.value = null
    error.value = null
    comparison.value = {
        subject,
        before,
        after,
        tables: [],
        rows: {},
    }

    try {
        const tables = await get<Comparison[]>(comparisonUrl(null))

        if (run !== comparisonRun) {
            return
        }

        comparison.value.tables = tables

        for (const item of tables.filter(comparable)) {
            comparison.value.rows[item.table] = 'loading'
        }

        for (const item of tables.filter(comparable)) {
            try {
                const diff = await get<RowDiff>(comparisonUrl(item.table, 0))

                if (run !== comparisonRun) {
                    return
                }

                comparison.value.rows[item.table] = diff.counts
            } catch (failure) {
                if (run !== comparisonRun) {
                    return
                }

                comparison.value.rows[item.table] = (failure as Error).message
            }
        }
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const compare = async (snapshot: Snapshot) => {
    compareTarget.value = ''
    await loadComparison(snapshot, snapshot, null)
}

const compareWith = async () => {
    if (comparison.value === null) {
        return
    }

    const subject = comparison.value.subject
    const other = overview.value?.snapshots.find((item) => item.id === compareTarget.value)

    if (other === undefined) {
        await loadComparison(subject, subject, null)

        return
    }

    const [older, newer] = other.createdAt < subject.createdAt ? [other, subject] : [subject, other]
    await loadComparison(subject, older, newer)
}

const recover = async (operation: Operation) => {
    const what = operation.kind === 'restore'
        ? 'Tables copied so far are removed and the tables saved before the restore are moved back into '
            + `${database}.`
        : 'The incomplete saved state is deleted.'
    const answer = await askConfirmation({
        title: `Roll back the unfinished ${operation.kind}?`,
        message: `It started ${dateTime(operation.createdAt)}. ${what}`,
        action: 'Roll back',
    })

    if (answer === null) {
        return
    }

    try {
        await post(`/api/c/${encodeURIComponent(connection)}/operations/${operation.id}/recover`)
    } catch (failure) {
        error.value = (failure as Error).message
    }

    await load()
}

const cancel = async () => {
    if (running.value !== null) {
        await post(`/api/operations/${running.value.id}/cancel`)
    }
}

onMounted(async () => {
    await Promise.all([load(), loadMigrations()])

    if (running.value !== null) {
        watchOperation(running.value.id)
    }
})

onBeforeUnmount(() => {
    if (timer !== null) {
        clearInterval(timer)
    }
})
</script>

<template>
    <div class="page">
        <div class="intro">
            <div>
                <h2>Saved states</h2>
                <p class="muted">
                    Save {{ database }} before a risky migration and get back with one click.
                    <template v-if="postgres">
                        A state is a template copy of the whole database on the same server.
                    </template>
                    <template v-else-if="sqlite">
                        A state is a copy of the database file kept in the Strata data directory.
                    </template>
                    <template v-else>
                        A state is a full copy of tables, views, triggers, routines and events on the same server.
                    </template>
                </p>
            </div>
        </div>
        <div v-if="error" class="callout error"><CircleAlert class="icon" />{{ error }}</div>
        <div v-if="! props.writable" class="callout warning">
            <CircleAlert class="icon" />
            <span>
                {{ database }} is read-only for Strata. Add it to the <code>writable</code> list of the connection
                to save and restore states.
            </span>
        </div>
        <div v-for="operation in unfinished" :key="operation.id" class="callout error">
            <CircleAlert class="icon" />
            <span class="grow">
                An earlier {{ operation.kind }} from {{ dateTime(operation.createdAt) }} did not finish
                (step {{ operation.step }}{{ operation.error ? `: ${operation.error}` : '' }}).
            </span>
            <button class="btn" @click="recover(operation)"><Undo2 class="icon-sm" />Roll it back</button>
        </div>
        <div v-for="operation in recent" :key="operation.id" class="callout">
            <CircleAlert class="icon" />
            <span>
                The {{ operation.kind }} {{ relativeTime(operation.createdAt) }} was rolled back: {{ operation.error }}
            </span>
        </div>

        <div v-if="overview" class="stats">
            <div class="card stat-card">
                <span class="stat-icon"><Database class="icon" /></span>
                <div
                    class="stat"
                >
                    <span class="label">Database size</span>
                    <span class="value">{{ bytes(overview.databaseSizeBytes) }}</span>
                </div>
            </div>
            <div class="card stat-card">
                <span class="stat-icon"><Layers class="icon" /></span>
                <div
                    class="stat"
                >
                    <span class="label">Saved states</span><span class="value">{{ overview.snapshots.length }}</span>
                </div>
            </div>
            <div class="card stat-card">
                <span class="stat-icon"><HardDrive class="icon" /></span>
                <div class="stat">
                    <span class="label">Space used by states</span>
                    <span class="value">{{ bytes(overview.totalSizeBytes) }}</span>
                </div>
            </div>
        </div>

        <div v-if="running" class="card running">
            <div class="running-head">
                <span class="spinner" />
                <strong>{{ running.kind === 'save' ? 'Saving the current state' : 'Restoring' }}</strong>
                <span class="muted small">
                    {{ running.progress?.step }}
                    <code v-if="running.progress?.table">{{ running.progress.table }}</code>
                </span>
                <span class="spacer" />
                <button class="btn" @click="cancel"><X class="icon-sm" />Cancel</button>
            </div>
            <div v-if="running.progress && running.progress.total > 0" class="progress">
                <span :style="{ width: `${(running.progress.done / running.progress.total) * 100}%` }" />
            </div>
        </div>

        <form v-if="props.writable && ! running" class="card save-form" @submit.prevent="save">
            <span class="save-icon"><Save class="icon" /></span>
            <input v-model="name" class="input grow" placeholder="Name, e.g. before migration 42">
            <input v-model="note" class="input grow" placeholder="Note (optional)">
            <button type="submit" class="btn primary"><Save class="icon-sm" />Save current state</button>
            <span v-if="overview" class="faint small full">
                Needs about {{ bytes(overview.databaseSizeBytes) }}
                {{ sqlite ? 'in the Strata data directory' : 'on the database server' }}<template
                    v-if="overview.databaseSizeBytes <= overview.instantRestoreBytes"
                >, twice that with the ready copy for instant restore</template>.
                <template v-if="postgres">
                    No other application may be connected to {{ database }} while it is copied.
                </template>
                <template v-else-if="sqlite">Writes to {{ database }} wait while the file is copied.</template>
                <template v-else>Writes to {{ database }} wait while the tables are copied.</template>
            </span>
        </form>

        <div v-if="cleanup.length > 0" class="callout warning">
            <CircleAlert class="icon" />
            <span class="grow">
                {{ cleanup.length }} automatic save(s) are older than the newest ones kept by default.
            </span>
            <button v-if="props.writable" class="btn" @click="remove(cleanup)">
                <Trash2 class="icon-sm" />Free {{ bytes(cleanupSize) }}
            </button>
        </div>

        <div v-if="overview" class="card">
            <div
                class="card-head"
            >
                <h3>States of {{ database }}</h3><span class="badge">{{ overview.snapshots.length }}</span>
                <span class="spacer" />
                <span
                    v-if="overview.branch !== null"
                    class="current-branch"
                    title="Set by strata switch from a git hook; its data is saved when you switch to another branch"
                >
                    <GitBranch class="icon-sm" />on branch <strong class="mono">{{ overview.branch }}</strong>
                </span>
            </div>
            <div v-if="overview.snapshots.length === 0" class="empty-state">
                <span class="empty-icon"><Layers class="icon" /></span>
                <h3>No saved states yet</h3>
                <p>Save the current state before you run a migration or a risky import.</p>
            </div>
            <div
                v-for="snapshot in overview.snapshots"
                :key="snapshot.id"
                class="state"
                :class="{ stale: snapshot.suggestCleanup }"
            >
                <span class="state-icon" :class="snapshot.kind">
                    <RotateCcw v-if="snapshot.kind === 'auto'" class="icon-sm" />
                    <GitBranch v-else-if="snapshot.kind === 'branch'" class="icon-sm" />
                    <Save v-else class="icon-sm" />
                </span>
                <div class="state-text">
                    <div class="state-title">
                        <strong>{{ snapshot.name }}</strong>
                        <span class="badge" :class="kindBadges[snapshot.kind].class">
                            {{ kindBadges[snapshot.kind].label }}
                        </span>
                        <span v-if="! snapshot.complete" class="badge error">incomplete</span>
                        <span
                            v-if="snapshot.instant"
                            class="badge success"
                            title="A ready copy is kept, so restoring this state takes a moment"
                        >
                            instant restore
                        </span>
                    </div>
                    <span class="muted small">
                        <Clock class="icon-sm inline" /> {{ relativeTime(snapshot.createdAt) }}
                        · {{ snapshot.tables.length }} tables · {{ bytes(snapshot.sizeBytes) }}
                        <template v-if="snapshot.note"> · {{ snapshot.note }}</template>
                    </span>
                </div>
                <div class="state-actions">
                    <button
                        v-if="props.writable && snapshot.complete"
                        class="btn primary"
                        :disabled="running !== null"
                        @click="restore(snapshot)"
                    >
                        <RotateCcw class="icon-sm" />Restore
                    </button>
                    <button
                        class="btn ghost icon-only"
                        title="Compare with the current database or another state"
                        @click="compare(snapshot)"
                    >
                        <GitCompare class="icon-sm" />
                    </button>
                    <a
                        :href="`${root}/snapshots/${snapshot.id}/export`"
                        class="btn ghost icon-only"
                        title="Download as SQL"
                    >
                        <Download class="icon-sm" />
                    </a>
                    <button
                        v-if="props.writable"
                        class="btn ghost icon-only danger"
                        title="Delete"
                        :disabled="running !== null"
                        @click="remove([snapshot])"
                    >
                        <Trash2 class="icon-sm" />
                    </button>
                </div>
            </div>
        </div>

        <div v-if="overview && migrations" class="card">
            <div class="card-head">
                <GitCommitVertical class="icon-sm faint" />
                <h3>Migrations</h3>
                <span class="badge">{{ migrations.tool }}</span>
                <span class="faint small mono">{{ migrations.table }}</span>
                <span class="spacer" />
                <span class="faint small">
                    {{ migrations.limited ? `newest ${migrations.migrations.length}` : migrations.migrations.length }}
                    applied
                </span>
            </div>
            <div v-if="migrations.migrations.length === 0" class="empty-state">
                <span class="empty-icon"><GitCommitVertical class="icon" /></span>
                <h3>No migration has run yet</h3>
            </div>
            <table v-else class="data-table migrations">
                <thead>
                    <tr>
                        <th>Migration</th>
                        <th>Applied</th>
                        <th>Latest state saved before it</th>
                        <th />
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="(migration, index) in migrationRows" :key="`${index}:${migration.name}`">
                        <td class="mono">{{ migration.name }}</td>
                        <td class="muted nowrap" :title="migration.executedAt ?? ''">
                            {{ migration.executedAt === null ? '—' : dateTime(migration.executedAt) }}
                        </td>
                        <td>
                            <span v-if="migration.before" class="before">
                                <Save class="icon-sm faint" />{{ migration.before.name }}
                                <span class="faint">· {{ relativeTime(migration.before.createdAt) }}</span>
                            </span>
                            <span v-else-if="migration.executedAt === null" class="faint">
                                {{ migrations.tool }} does not store when it ran
                            </span>
                            <span v-else class="faint">No state from before</span>
                        </td>
                        <td class="num">
                            <button
                                v-if="props.writable && migration.before"
                                class="btn small"
                                :disabled="running !== null"
                                :title="`Restore ${database} to the state saved before this migration`"
                                @click="restore(migration.before)"
                            >
                                <RotateCcw class="icon-sm" />Back to before
                            </button>
                        </td>
                    </tr>
                </tbody>
            </table>
            <div v-if="(migrations.migrations.length > migrationLimit)" class="more">
                <button class="btn ghost small" @click="showAllMigrations = ! showAllMigrations">
                    {{ showAllMigrations ? 'Show fewer' : `Show all ${migrations.migrations.length}` }}
                </button>
            </div>
            <p class="faint small hint">
                Times without a time zone are read as your local time. Save a state before you migrate, or run
                <code>strata save {{ database }}</code> in the Strata container from your migration script.
            </p>
        </div>

        <QueryCheckPanel
            v-if="overview"
            :connection="connection"
            :database="database"
            :writable="props.writable"
            :busy="running !== null"
            @restore="restoreById"
        />

        <div v-if="comparison" class="card comparison">
            <div class="card-head">
                <GitCompare class="icon-sm faint" />
                <h3 class="between">
                    <span>{{ sideName(comparison.before) }}</span>
                    <ArrowRight class="icon-sm faint" />
                    <span>{{ sideName(comparison.after) }}</span>
                </h3>
                <span class="spacer" />
                <span class="select">
                    <select v-model="compareTarget" aria-label="Compare with" @change="compareWith">
                        <option value="">With the current {{ database }}</option>
                        <optgroup label="With another saved state">
                            <option
                                v-for="item in overview?.snapshots.filter((state) => state.id
                                    !== comparison?.subject.id) ?? []"
                                :key="item.id"
                                :value="item.id"
                            >
                                {{ item.name }} · {{ relativeTime(item.createdAt) }}
                            </option>
                        </optgroup>
                    </select>
                    <ChevronDown class="icon-sm chevron" />
                </span>
                <button
                    class="btn ghost icon-only"
                    title="Close"
                    @click="comparison = null; rowDiff = null"
                >
                    <X class="icon-sm" />
                </button>
            </div>
            <p v-if="comparison.tables.length > 0" class="summary small">
                <template v-if="comparisonTotals.loading">Counting changed rows…</template>
                <template v-else-if="comparisonTotals.tables === 0">No differences.</template>
                <template v-else>
                    {{ comparisonTotals.tables }}
                    {{ comparisonTotals.tables === 1 ? 'table differs' : 'tables differ' }}
                    · <span class="added">{{ count(comparisonTotals.added) }} added</span>
                    · <span class="removed">{{ count(comparisonTotals.removed) }} removed</span>
                    · <span class="changed">{{ count(comparisonTotals.changed) }} changed</span> rows
                </template>
            </p>
            <div class="table-scroll">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>Table</th>
                            <th class="num">Rows before</th>
                            <th class="num">Rows after</th>
                            <th class="num">Added</th>
                            <th class="num">Removed</th>
                            <th class="num">Changed</th>
                            <th>Change</th>
                            <th />
                        </tr>
                    </thead>
                    <tbody>
                        <tr
                            v-for="item in comparison.tables"
                            :key="item.table"
                            :class="{ same: ! tableChanged(item) && rowCounts(item.table) !== null }"
                        >
                            <td class="mono">{{ item.table }}</td>
                            <td class="num">{{ item.savedRows === null ? '—' : count(item.savedRows) }}</td>
                            <td class="num">{{ item.currentRows === null ? '—' : count(item.currentRows) }}</td>
                            <template v-if="rowCounts(item.table)">
                                <td class="num added">{{ count(rowCounts(item.table)?.added ?? 0) }}</td>
                                <td class="num removed">{{ count(rowCounts(item.table)?.removed ?? 0) }}</td>
                                <td class="num changed">{{ count(rowCounts(item.table)?.changed ?? 0) }}</td>
                            </template>
                            <td v-else-if="comparison.rows[item.table] === 'loading'" class="num faint" colspan="3">
                                counting…
                            </td>
                            <td
                                v-else
                                class="num faint"
                                colspan="3"
                                :title="rowProblem(item.table)"
                            >
                                —
                            </td>
                            <td>
                                <span v-if="item.savedRows === null" class="badge success">table added</span>
                                <span v-else-if="item.currentRows === null" class="badge error">table dropped</span>
                                <span v-else-if="item.schemaChanged" class="badge warning">schema changed</span>
                                <span v-else-if="tableChanged(item)" class="badge info">rows changed</span>
                                <span v-else-if="rowCounts(item.table)" class="faint small">same</span>
                                <span v-else-if="item.savedRows !== item.currentRows" class="badge info">
                                    rows changed
                                </span>
                            </td>
                            <td class="actions-cell">
                                <button
                                    v-if="comparable(item) && (rowCounts(item.table) === null || tableChanged(item))"
                                    class="btn ghost"
                                    @click="compareRows(item.table)"
                                >
                                    Rows
                                </button>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>

        <RowDiffPanel
            v-if="rowDiff && comparison"
            :diff="rowDiff"
            :before="sideName(comparison.before)"
            :after="sideName(comparison.after)"
            @close="rowDiff = null"
        />
    </div>
</template>

<style scoped>
h2 {
    font-size: 18px;
    font-weight: 650;
}

.intro p {
    margin: 4px 0 0;
    max-width: 720px;
}

.small {
    font-size: 12px;
}

.grow {
    flex: 1;
}

.stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
}

.stat-card {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 16px;
}

.stat-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.running {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border-color: var(--accent);
}

.running-head {
    display: flex;
    align-items: center;
    gap: 10px;
}

.spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--accent-soft);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.save-form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 12px 14px;
}

.save-icon {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.full {
    flex-basis: 100%;
    padding-left: 42px;
}

.state {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
}

.state + .state {
    border-top: 1px solid var(--border);
}

.state.stale {
    background: var(--warning-soft);
}

.state-icon {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: var(--subtle);
    color: var(--muted);
    flex-shrink: 0;
}

.state-icon.manual {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.state-icon.branch {
    background: var(--info-soft);
    color: var(--info-text);
}

.current-branch {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--muted);
    font-size: 13px;
}

.current-branch strong {
    overflow: hidden;
    color: var(--text);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.state-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.state-title {
    display: flex;
    align-items: center;
    gap: 8px;
}

.inline {
    vertical-align: -2px;
}

.state-actions {
    display: flex;
    align-items: center;
    gap: 4px;
}
.actions-cell {
    text-align: right;
}

.migrations td {
    vertical-align: middle;
}

.migrations td.mono {
    word-break: break-all;
}

.migrations .btn {
    white-space: nowrap;
}

.before {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.nowrap {
    white-space: nowrap;
}

.more {
    padding: 8px 12px 0;
}

.hint {
    margin: 0;
    padding: 10px 16px 14px;
}

@media (width <= 560px) {
    .stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
    }

    .stat-card:last-child:nth-child(odd) {
        grid-column: span 2;
    }

    .stat-card {
        gap: 10px;
        padding: 12px 14px;
    }

    .stat-icon,
    .save-icon {
        display: none;
    }

    .save-form .input {
        flex: 1 1 100%;
    }

    .save-form .btn {
        flex: 1 1 100%;
        justify-content: center;
    }

    .full {
        padding-left: 0;
    }

    .state {
        flex-wrap: wrap;
        padding: 12px 14px;
    }

    .state-text {
        flex-basis: calc(100% - 44px);
    }

    .state-actions {
        flex: 1 1 100%;
        flex-wrap: wrap;
        justify-content: flex-end;
    }
}
.comparison .card-head .select select {
    min-width: 220px;
}

.between {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.summary {
    margin: 0;
    padding: 10px 16px;
    border-bottom: 1px solid var(--border);
}

.added {
    color: var(--success-text);
}

.removed {
    color: var(--error-text);
}

.changed {
    color: var(--warning-text);
}

tr.same td {
    color: var(--faint);
}

@media (max-width: 720px) {
    .comparison .card-head {
        flex-wrap: wrap;
    }

    .comparison .card-head .select {
        order: 5;
        width: 100%;
    }

    .comparison .card-head .select select {
        min-width: 0;
        width: 100%;
    }
}
</style>
