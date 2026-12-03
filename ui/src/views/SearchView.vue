<script setup lang="ts">
import { ExternalLink, Search, SearchX, Table2 } from 'lucide-vue-next'
import { ref } from 'vue'
import { useRoute } from 'vue-router'
import { base, post, type Row, type SearchHit } from '../api'
import { cell } from '../format'

const route = useRoute()
const connection = String(route.params.connection)
const database = String(route.params.database)
const term = ref('')
const exact = ref(false)
const hits = ref<SearchHit[] | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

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
        <form class="card search-card" @submit.prevent="search">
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
        <div v-if="error" class="callout error">{{ error }}</div>
        <div v-if="busy" class="card card-body skeletons">
            <div v-for="index in 4" :key="index" class="skeleton" />
        </div>
        <div v-else-if="hits && hits.length === 0" class="card empty-state">
            <span class="empty-icon"><SearchX class="icon" /></span>
            <h3>Nothing found</h3>
            <p>No table contains "{{ term }}". Try a shorter value or switch off the exact match.</p>
        </div>
        <div v-for="hit in hits ?? []" :key="hit.table" class="card">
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
