<script setup lang="ts">
import { ArrowRightLeft, Check, ChevronDown, CircleCheck, Copy, GitCompare, SquareTerminal } from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { base, get, setDraft, type SchemaDiff, type SnapshotOverview } from '../api'
import { relativeTime } from '../format'
import { state } from '../state'

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const states = ref<SnapshotOverview['snapshots']>([])
const other = ref('')
const direction = ref<'toOther' | 'fromOther'>('fromOther')
const diff = ref<SchemaDiff | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const copied = ref(false)
const databases = computed(() => (state.databases[connection] ?? [])
    .filter((item) => ! item.system && item.name !== database))
const otherLabel = computed(() => {
    const snapshot = states.value.find((item) => item.storageDatabase === other.value)

    return snapshot === undefined ? other.value : `state "${snapshot.name}"`
})
const from = computed(() => direction.value === 'fromOther' ? database : other.value)
const to = computed(() => direction.value === 'fromOther' ? other.value : database)
const sql = computed(() => diff.value?.statements.join('\n\n') ?? '')
const kindClass = {
    added: 'success',
    removed: 'error',
    changed: 'warning',
}

const compare = async () => {
    if (other.value === '') {
        return
    }

    busy.value = true
    error.value = null

    try {
        diff.value = await get<SchemaDiff>(`/api/c/${encodeURIComponent(connection)}/diff?from=`
            + `${encodeURIComponent(from.value)}&to=${encodeURIComponent(to.value)}`)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const copy = async () => {
    await navigator.clipboard.writeText(sql.value)
    copied.value = true
    setTimeout(() => {
        copied.value = false
    }, 1500)
}

const openInEditor = async () => {
    const target = from.value.startsWith('__strata_') ? database : from.value
    setDraft(connection, target, sql.value)
    await router.push(`/c/${connection}/db/${target}/query`)
}

onMounted(async () => {
    states.value = (await get<SnapshotOverview>(`${base(connection, database)}/snapshots`)).snapshots
        .filter((item) => item.complete)
})
</script>

<template>
    <div class="page">
        <div class="card picker">
            <span class="picker-icon"><GitCompare class="icon" /></span>
            <div class="picker-text">
                <h3>Compare the schema of {{ database }}</h3>
                <p class="muted small">
                    Shows table, column, index and foreign key differences and writes the ALTER statements that turn
                    one schema into the other. Nothing is changed until you run them yourself.
                </p>
            </div>
            <div class="controls">
                <span class="select">
                    <select v-model="other" @change="compare">
                        <option value="" disabled>Compare with…</option>
                        <optgroup v-if="states.length > 0" label="Saved states of this database">
                            <option v-for="item in states" :key="item.id" :value="item.storageDatabase">
                                {{ item.name }} · {{ relativeTime(item.createdAt) }}
                            </option>
                        </optgroup>
                        <optgroup label="Other databases">
                            <option
                                v-for="item in databases"
                                :key="item.name"
                                :value="item.name"
                            >
                                {{ item.name }}
                            </option>
                        </optgroup>
                    </select>
                    <ChevronDown class="icon-sm chevron" />
                </span>
                <div class="segmented">
                    <button
                        type="button"
                        :class="{ active: direction === 'fromOther' }"
                        @click="direction = 'fromOther'; compare()"
                    >
                        Make {{ database }} like it
                    </button>
                    <button
                        type="button"
                        :class="{ active: direction === 'toOther' }"
                        @click="direction = 'toOther'; compare()"
                    >
                        Make it like {{ database }}
                    </button>
                </div>
            </div>
        </div>

        <div v-if="error" class="callout error">{{ error }}</div>
        <div v-if="busy" class="card card-body skeletons"><div v-for="index in 4" :key="index" class="skeleton" /></div>

        <template v-else-if="diff">
            <div v-if="diff.changes.length === 0" class="card empty-state">
                <span class="empty-icon"><CircleCheck class="icon" /></span>
                <h3>The schemas are the same</h3>
                <p>{{ diff.unchanged }} tables match column for column.</p>
            </div>
            <template v-else>
                <div class="card">
                    <div class="card-head">
                        <ArrowRightLeft class="icon-sm faint" />
                        <h3>{{ diff.changes.length }} table(s) differ</h3>
                        <span
                            class="muted small"
                        >
                            {{ diff.unchanged }} unchanged · migrating {{ from === database ? database : otherLabel }}
                        </span>
                    </div>
                    <div v-for="change in diff.changes" :key="change.table" class="change">
                        <div class="change-head">
                            <span class="badge" :class="kindClass[change.kind]">{{ change.kind }}</span>
                            <strong class="mono">{{ change.table }}</strong>
                        </div>
                        <ul>
                            <li v-for="detail in change.details" :key="detail" class="mono small">{{ detail }}</li>
                        </ul>
                    </div>
                </div>
                <div class="card">
                    <div class="card-head">
                        <SquareTerminal class="icon-sm faint" />
                        <h3>Migration SQL</h3>
                        <span class="spacer" />
                        <button class="btn ghost" @click="copy">
                            <Check v-if="copied" class="icon-sm" /><Copy v-else class="icon-sm" />
                            {{ copied ? 'Copied' : 'Copy' }}
                        </button>
                        <button
                            class="btn"
                            @click="openInEditor"
                        >
                            <SquareTerminal class="icon-sm" />Open in query editor
                        </button>
                    </div>
                    <div class="card-body"><pre class="code-block sql">{{ sql }}</pre></div>
                </div>
            </template>
        </template>

        <div v-else class="card empty-state">
            <span class="empty-icon"><GitCompare class="icon" /></span>
            <h3>Pick what to compare with</h3>
            <p>A saved state shows what a migration changed; another database shows how two projects drifted apart.</p>
        </div>
    </div>
</template>

<style scoped>
.picker {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px;
    padding: 16px;
}

.picker-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.picker-text {
    flex: 1;
    min-width: 260px;
}

.picker-text p {
    margin: 2px 0 0;
}

h3 {
    font-size: 14px;
    font-weight: 650;
}

.controls {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
}

.controls .select select {
    min-width: 240px;
}

.small {
    font-size: 12.5px;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.change {
    padding: 10px 16px;
}

.change + .change {
    border-top: 1px solid var(--border);
}

.change-head {
    display: flex;
    align-items: center;
    gap: 8px;
}

.change ul {
    margin: 6px 0 0;
    padding-left: 20px;
    color: var(--text-2);
}

.sql {
    max-height: 420px;
    overflow: auto;
}

@media (width <= 900px) {
    .picker-text {
        min-width: 0;
        flex-basis: 100%;
    }

    .controls,
    .controls .select {
        flex: 1 1 100%;
    }

    .controls .select select {
        width: 100%;
        min-width: 0;
    }
}
</style>
