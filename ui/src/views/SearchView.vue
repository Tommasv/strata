<script setup lang="ts">
import { CircleCheck, ExternalLink, Lock, Replace, Search, SearchX, Table2, TriangleAlert } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { base, post, type ReplacePlan, type Row, type SearchHit } from '../api'
import { askConfirmation } from '../confirm'
import { cell, count } from '../format'

const props = defineProps<{
    writable: boolean
}>()

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const term = ref('')
const exact = ref(false)
const hits = ref<SearchHit[] | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const mode = computed<'find' | 'replace'>(() => route.query.mode === 'replace' ? 'replace' : 'find')
const find = ref('')
const replacement = ref('')
const plan = ref<ReplacePlan | null>(null)
const result = ref<ReplacePlan | null>(null)
const saveState = ref(true)
const showStatements = ref(false)
const planned = ref<{
    find: string
    replacement: string
} | null>(null)
const stale = computed(() => planned.value !== null
    && (planned.value.find !== find.value || planned.value.replacement !== replacement.value))
const changingColumns = computed(() => (plan.value?.columns ?? []).filter((column) => column.rows > 0).length)
const changing = computed(() => (plan.value?.columns ?? []).reduce((sum, column) => sum + column.rows, 0))
const skipped = computed(() => (plan.value?.columns ?? []).reduce((sum, column) => sum + column.serialized, 0))
const changed = computed(() => (result.value?.columns ?? []).reduce((sum, column) => sum + (column.changed ?? 0), 0))

const switchMode = (next: 'find' | 'replace') => {
    void router.replace({
        query: next === 'find' ? {} : {
            mode: next,
        },
    })
}

watch(mode, () => {
    error.value = null
})

const preview = async () => {
    busy.value = true
    error.value = null
    result.value = null

    try {
        plan.value = await post<ReplacePlan>(`${base(connection, database)}/replace`, {
            term: find.value,
            replacement: replacement.value,
            preview: true,
        })
        planned.value = {
            find: find.value,
            replacement: replacement.value,
        }
    } catch (failure) {
        error.value = (failure as Error).message
        plan.value = null
    } finally {
        busy.value = false
    }
}

const replace = async () => {
    if (plan.value === null || stale.value) {
        return
    }

    const answer = await askConfirmation({
        title: `Replace in ${count(changing.value)} rows?`,
        message: `Every "${find.value}" in ${count(changing.value)} rows of ${plan.value.columns.length} columns `
            + `becomes "${replacement.value}", in one transaction.`
            + (saveState.value ? ' The current state is saved first, so you can restore it.' : ''),
        action: 'Replace',
        code: plan.value.statements.join(';\n'),
        expected: database,
    })

    if (answer === null) {
        return
    }

    busy.value = true
    error.value = null

    try {
        result.value = await post<ReplacePlan>(`${base(connection, database)}/replace`, {
            term: find.value,
            replacement: replacement.value,
            saveState: saveState.value,
            confirmText: answer,
        })
        plan.value = null
        planned.value = null
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const search = async () => {
    busy.value = true
    error.value = null

    try {
        hits.value = await post<SearchHit[]>(`${base(connection, database)}/search`, {
            term: term.value,
            exact: exact.value,
        })
        searched.value = term.value.trim()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const searched = ref('')

const highlight = (text: string): Array<{
    text: string
    match: boolean
}> => {
    const needle = searched.value.toLowerCase()

    if (needle === '') {
        return [
            {
                text,
                match: false,
            },
        ]
    }

    const parts: Array<{
        text: string
        match: boolean
    }> = []
    const lower = text.toLowerCase()
    let position = 0

    for (let found = lower.indexOf(needle); found !== -1; found = lower.indexOf(needle, position)) {
        if (found > position) {
            parts.push({
                text: text.slice(position, found),
                match: false,
            })
        }

        parts.push({
            text: text.slice(found, found + needle.length),
            match: true,
        })
        position = found + needle.length
    }

    parts.push({
        text: text.slice(position),
        match: false,
    })

    return parts.filter((part) => part.text !== '')
}

const rowLink = (hit: SearchHit, row: Row) => ({
    path: `/c/${connection}/db/${database}/t/${hit.table}`,
    query: {
        filters: JSON.stringify(hit.primaryKey.map((column) => ({
            column,
            operator: 'eq',
            value: String(row[column]),
        }))),
    },
})
</script>

<template>
    <div class="page">
        <div class="segmented modes" role="tablist" aria-label="Mode">
            <button :class="{ active: mode === 'find' }" @click="switchMode('find')">
                <Search class="icon-sm" />Find
            </button>
            <button :class="{ active: mode === 'replace' }" @click="switchMode('replace')">
                <Replace class="icon-sm" />Find and replace
            </button>
        </div>
        <template v-if="mode === 'replace'">
            <form class="card search-card replace-card" @submit.prevent="preview">
                <label class="field">
                    <span class="small muted">Find</span>
                    <input v-model="find" class="input mono" placeholder="https://old.example.test" spellcheck="false">
                </label>
                <label class="field">
                    <span class="small muted">Replace with</span>
                    <input
                        v-model="replacement"
                        class="input mono"
                        placeholder="https://mysite.test"
                        spellcheck="false"
                    >
                </label>
                <button type="submit" class="btn" :disabled="busy || find === ''">
                    <Search class="icon-sm" />Preview
                </button>
                <p class="faint small hint">
                    Case-sensitive, in every text column of every table. Values that look like serialized PHP are
                    left alone, because a different length would break them.
                </p>
            </form>
            <div v-if="error" class="callout error">{{ error }}</div>
            <div v-if="result" class="callout success">
                <CircleCheck class="icon" />
                Replaced in {{ count(changed) }} rows.{{ saveState ? ' The previous state is in States.' : '' }}
            </div>
            <div v-if="busy && ! plan" class="card card-body skeletons">
                <div v-for="index in 3" :key="index" class="skeleton" />
            </div>
            <div v-else-if="plan && plan.columns.length === 0 && plan.errors.length === 0" class="card empty-state">
                <span class="empty-icon"><SearchX class="icon" /></span>
                <h3>Nothing to replace</h3>
                <p>No text column contains "{{ planned?.find }}". The search is case-sensitive.</p>
            </div>
            <section v-else-if="plan" class="card">
                <div class="card-head">
                    <Replace class="icon-sm faint" />
                    <h3>
                        {{ count(changing) }} {{ changing === 1 ? 'row' : 'rows' }} in {{ changingColumns }}
                        {{ changingColumns === 1 ? 'column' : 'columns' }}
                    </h3>
                    <span v-if="skipped > 0" class="badge warning">{{ count(skipped) }} serialized skipped</span>
                    <span class="spacer" />
                    <button class="btn ghost" @click="showStatements = ! showStatements">
                        {{ showStatements ? 'Hide' : 'Show' }} statements
                    </button>
                </div>
                <div v-for="item in plan.errors" :key="item.table" class="card-body">
                    <div class="callout error">{{ item.table }}: {{ item.error }}</div>
                </div>
                <pre v-if="showStatements" class="code-block statements">{{ plan.statements.join(';\n') }};</pre>
                <div class="table-scroll">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Table</th>
                                <th>Column</th>
                                <th class="num">Rows to change</th>
                                <th class="num">Serialized, left alone</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in plan.columns" :key="`${item.table}.${item.column}`">
                                <td>
                                    <RouterLink :to="`/c/${connection}/db/${database}/t/${item.table}`" class="mono">
                                        {{ item.table }}
                                    </RouterLink>
                                </td>
                                <td class="mono">{{ item.column }}</td>
                                <td class="num">{{ count(item.rows) }}</td>
                                <td class="num" :class="{ faint: item.serialized === 0 }">
                                    <TriangleAlert v-if="item.serialized > 0" class="icon-sm warn" />
                                    {{ count(item.serialized) }}
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div class="card-body footer">
                    <div v-if="! props.writable" class="callout">
                        <Lock class="icon" />{{ database }} is read-only for Strata.
                    </div>
                    <template v-else>
                        <label class="switch">
                            <input v-model="saveState" type="checkbox">
                            <span class="track" />
                            Save the current state first
                        </label>
                        <span class="spacer" />
                        <span v-if="stale" class="faint small">The text changed; preview again.</span>
                        <button
                            class="btn primary"
                            :disabled="busy || stale || changing === 0 || plan.errors.length > 0"
                            @click="replace"
                        >
                            Replace in {{ count(changing) }} rows
                        </button>
                    </template>
                </div>
            </section>
        </template>
        <form v-else class="card search-card" @submit.prevent="search">
            <label class="search-field grow">
                <Search class="icon" />
                <input v-model="term" class="input big" placeholder="Find a value in every table of this database">
            </label>
            <label class="switch">
                <input v-model="exact" type="checkbox">
                <span class="track" />
                Exact match
            </label>
            <button type="submit" class="btn primary" :disabled="busy || term.trim() === ''">Search</button>
            <p class="faint small hint">
                Text columns are searched with LIKE, number and date columns when the value looks like one.
                At most 20 rows per table; every table query has a timeout.
            </p>
        </form>
        <div v-if="error && mode === 'find'" class="callout error">{{ error }}</div>
        <div v-if="busy && mode === 'find'" class="card card-body skeletons">
            <div v-for="index in 4" :key="index" class="skeleton" />
        </div>
        <div v-else-if="mode === 'find' && hits && hits.length === 0" class="card empty-state">
            <span class="empty-icon"><SearchX class="icon" /></span>
            <h3>Nothing found</h3>
            <p>No table contains "{{ term }}". Try a shorter value or switch off the exact match.</p>
        </div>
        <div v-for="hit in mode === 'find' ? hits ?? [] : []" :key="hit.table" class="card">
            <div class="card-head">
                <Table2 class="icon-sm faint" />
                <RouterLink :to="`/c/${connection}/db/${database}/t/${hit.table}`"><h3>{{ hit.table }}</h3></RouterLink>
                <span class="badge accent">{{ hit.rows.length }}{{ hit.limited ? '+' : '' }} rows</span>
            </div>
            <div v-if="hit.error" class="card-body"><div class="callout error">{{ hit.error }}</div></div>
            <div v-else class="table-scroll">
                <table class="data-table cells">
                    <thead>
                        <tr>
                            <th v-for="column in hit.columns" :key="column">{{ column }}</th>
                            <th />
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(row, index) in hit.rows" :key="index">
                            <td
                                v-for="column in hit.columns"
                                :key="column"
                                :class="{ 'cell-null': row[column] === null }"
                            >
                                <template v-for="(part, partIndex) in highlight(cell(row[column]))" :key="partIndex">
                                    <mark v-if="part.match">{{ part.text }}</mark>
                                    <template v-else>{{ part.text }}</template>
                                </template>
                            </td>
                            <td class="open-cell">
                                <RouterLink
                                    v-if="hit.primaryKey.length > 0"
                                    :to="rowLink(hit, row)"
                                    class="btn ghost icon-only"
                                    title="Open row"
                                >
                                    <ExternalLink class="icon-sm" />
                                </RouterLink>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </div>
</template>

<style scoped>
.search-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 14px 16px;
}

.modes {
    align-self: flex-start;
}

.replace-card {
    align-items: flex-end;
}

.field {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 4px;
    min-width: 220px;
}

.statements {
    max-height: 240px;
    margin: 0 16px 12px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
}

.footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    border-top: 1px solid var(--border);
}

.warn {
    color: var(--warning-text);
    vertical-align: -2px;
}

.grow {
    flex: 1;
    min-width: 260px;
}

.search-field .icon {
    left: 12px;
}

.input.big {
    height: 40px;
    padding-left: 38px;
    font-size: 14px;
}

.hint {
    flex-basis: 100%;
    margin: 0;
}

.small {
    font-size: 12px;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.open-cell {
    width: 44px;
}
mark {
    padding: 0 1px;
    border-radius: 3px;
    background: var(--warning-soft);
    color: var(--warning-text);
    font-weight: 600;
}
</style>
