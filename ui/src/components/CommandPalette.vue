<script setup lang="ts">
import {
    Activity,
    ArrowDownUp,
    CornerDownLeft,
    Database,
    Eye,
    GitCompare,
    Layers,
    Network,
    Plus,
    Search,
    SquareTerminal,
    Table2,
} from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref, watch, type Component } from 'vue'
import { useRouter } from 'vue-router'
import { get, type CatalogEntry } from '../api'
import { count } from '../format'
import { featuresOf, state } from '../state'

const props = defineProps<{
    connection: string
    database: string | null
}>()

const emit = defineEmits<{
    close: []
    newDatabase: []
}>()

type Item = {
    key: string
    label: string
    hint: string
    icon: Component
    group: string
    run: () => void
}

const router = useRouter()
const term = ref('')
const active = ref(0)
const input = ref<HTMLInputElement | null>(null)
const list = ref<HTMLDivElement | null>(null)
const catalog = ref<CatalogEntry[]>([])
const go = (path: string) => () => {
    emit('close')
    void router.push(path)
}

const items = computed<Item[]>(() => {
    const root = (database: string) => `/c/${props.connection}/db/${database}`
    const result: Item[] = []

    if (props.database !== null) {
        const pages: Array<[string, string, Component]> = [
            ['query', 'Query', SquareTerminal],
            ['states', 'Saved states', Layers],
            ...featuresOf(props.connection).schemaCompare
                ? [['compare', 'Compare schema', GitCompare] as [string, string, Component]]
                : [],
            ...featuresOf(props.connection).liveQueries
                ? [['live', 'Live queries', Activity] as [string, string, Component]]
                : [],
            ['relations', 'Relations', Network],
            ['search', 'Search in all tables', Search],
            ['transfer', 'Import & export', ArrowDownUp],
        ]

        for (const [path, label, icon] of pages) {
            result.push({
                key: `page:${path}`,
                label,
                hint: props.database,
                icon,
                group: 'This database',
                run: go(`${root(props.database)}/${path}`),
            })
        }
    }

    result.push({
        key: 'action:new',
        label: 'New database',
        hint: 'create and import',
        icon: Plus,
        group: 'Actions',
        run: () => {
            emit('close')
            emit('newDatabase')
        },
    })

    for (const database of state.databases[props.connection] ?? []) {
        result.push({
            key: `db:${database.name}`,
            label: database.name,
            hint: `${database.tables} tables`,
            icon: Database,
            group: 'Databases',
            run: go(root(database.name)),
        })
    }

    for (const entry of catalog.value) {
        result.push({
            key: `table:${entry.database}.${entry.table}`,
            label: entry.table,
            hint: `${entry.database}${entry.type === 'view' ? ' · view' : ` · ~${count(entry.rows)} rows`}`,
            icon: entry.type === 'view' ? Eye : Table2,
            group: 'Tables',
            run: go(`${root(entry.database)}/t/${entry.table}`),
        })
    }

    return result
})

const score = (item: Item, query: string): number => {
    const haystack = `${item.label} ${item.hint}`.toLowerCase()
    const label = item.label.toLowerCase()

    if (label === query) {
        return 0
    }

    if (label.startsWith(query)) {
        return 1
    }

    if (haystack.includes(query)) {
        return 2
    }

    let position = 0

    for (const char of query) {
        position = haystack.indexOf(char, position)

        if (position === -1) {
            return -1
        }

        position++
    }

    return 3
}

const results = computed(() => {
    const query = term.value.trim().toLowerCase()

    if (query === '') {
        return items.value.filter((item) => item.group !== 'Tables'
            || item.hint.startsWith(props.database ?? '\0')).slice(0, 40)
    }

    return items.value
        .map((item) => ({
            item,
            match: score(item, query),
        }))
        .filter((entry) => entry.match !== -1)
        .map((entry) => ({
            item: entry.item,
            rank: entry.match + (entry.item.hint.startsWith(props.database ?? '\0') ? -0.5 : 0),
        }))
        .sort((a, b) => a.rank - b.rank || a.item.label.length - b.item.label.length)
        .slice(0, 40)
        .map((entry) => entry.item)
})

const onKey = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
        event.preventDefault()
        active.value = Math.min(active.value + 1, results.value.length - 1)
    } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        active.value = Math.max(active.value - 1, 0)
    } else if (event.key === 'Enter') {
        event.preventDefault()
        results.value[active.value]?.run()
    } else if (event.key === 'Escape') {
        emit('close')
    }
}

watch(term, () => {
    active.value = 0
})

watch(active, async () => {
    await nextTick()
    list.value?.querySelector('.active')?.scrollIntoView({
        block: 'nearest',
    })
})

onMounted(async () => {
    await nextTick()
    input.value?.focus()
    catalog.value = await get<CatalogEntry[]>(`/api/c/${encodeURIComponent(props.connection)}/catalog`)
})
</script>

<template>
    <div class="overlay" @click.self="emit('close')">
        <div class="palette">
            <label class="search">
                <Search class="icon faint" />
                <input
                    ref="input"
                    v-model="term"
                    placeholder="Jump to a database, table or page…"
                    autocomplete="off"
                    spellcheck="false"
                    @keydown="onKey"
                >
                <span class="kbd">esc</span>
            </label>
            <div ref="list" class="results scroll">
                <template v-for="(item, index) in results" :key="item.key">
                    <div
                        v-if="index === 0 || results[index - 1].group !== item.group"
                        class="group"
                    >
                        {{ item.group }}
                    </div>
                    <button
                        class="result"
                        :class="{ active: index === active }"
                        @mouseenter="active = index"
                        @click="item.run()"
                    >
                        <component :is="item.icon" class="icon-sm faint" />
                        <span class="label">{{ item.label }}</span>
                        <span class="hint faint">{{ item.hint }}</span>
                        <CornerDownLeft v-if="index === active" class="icon-sm faint" />
                    </button>
                </template>
                <p v-if="results.length === 0" class="faint empty">Nothing matches „{{ term }}“.</p>
            </div>
        </div>
    </div>
</template>

<style scoped>
.overlay {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 12vh 24px 24px;
    background: rgb(10 10 14 / 0.4);
    backdrop-filter: blur(2px);
}

.palette {
    display: flex;
    flex-direction: column;
    width: min(620px, 100%);
    max-height: 64vh;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.search {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
}

.search input {
    flex: 1;
    border: none;
    background: transparent;
    font-size: 15px;
    outline: none;
}

.results {
    padding: 6px;
}

.group {
    padding: 8px 10px 4px;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
}

.result {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    height: 36px;
    padding: 0 10px;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-2);
    text-align: left;
}

.result.active {
    background: var(--accent-soft);
    color: var(--text);
}

.label {
    font-weight: 500;
}

.hint {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
}

.empty {
    padding: 16px;
    margin: 0;
    text-align: center;
}
</style>
