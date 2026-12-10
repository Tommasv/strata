<script setup lang="ts">
import { ArrowDown, ArrowUp, EyeOff, Search } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import {
    post,
    type Column,
    type EngineKind,
    type Filter,
    type ForeignKey,
    type ValueCounts,
    type ValueRange,
} from '../api'
import { booleanValues } from '../fieldKind'
import { cellFilterValue, dateRangeFilter, datePresets, presetRange, type FilterKind } from '../filters'
import { foreignLabels, searchForeign } from '../foreignLabels'

const props = defineProps<{
    column: Column
    kind: FilterKind
    filter: Filter | null
    others: Filter[]
    root: string
    connection: string
    engine: EngineKind
    foreignKey: ForeignKey | null
    sorted: 'asc' | 'desc' | null
    hideable: boolean
}>()

const emit = defineEmits<{
    apply: [filter: Filter | null, labels: Record<string, string>]
    sort: [direction: 'asc' | 'desc']
    hide: []
}>()

type Option = {
    value: string
    label: string
}

const listOf = (filter: Filter | null): string[] => {
    if (filter === null || filter.value === undefined) {
        return []
    }

    return Array.isArray(filter.value) ? filter.value : filter.value.split(',').map((item) => item.trim())
}

const textOperators = ['contains', 'eq', 'startsWith', 'neq']
const textLabels: Record<string, string> = {
    contains: 'contains',
    eq: '=',
    startsWith: 'starts with',
    neq: '≠',
}
const current = props.filter
const single = current !== null && typeof current.value === 'string' ? current.value : ''
const range = current?.operator === 'between' ? listOf(current) : []
const withTime = /time/i.test(props.column.dataType)

const textOperator = ref(current !== null && textOperators.includes(current.operator) ? current.operator : 'contains')
const text = ref(current !== null && textOperators.includes(current.operator) ? single : '')
const dateOnly = (value: string): string => props.kind === 'date' ? value.slice(0, 10) : value
const from = ref(dateOnly(range[0] ?? (['gt', 'gte'].includes(current?.operator ?? '') ? single : '')))
const to = ref(dateOnly(range[1] ?? (['lt', 'lte'].includes(current?.operator ?? '') ? single : '')))
const counts = ref<Map<string, number> | null>(null)
const bounds = ref<ValueRange | null>(null)
const countError = ref<string | null>(null)
const labels = ref<Record<string, string>>({})
const found = ref<Option[] | null>(null)
const term = ref('')
const searching = ref(false)

if (props.kind === 'number' && current?.operator === 'eq') {
    from.value = single
    to.value = single
}

const baseOptions = computed<Option[]>(() => {
    if (props.kind === 'enum') {
        return (props.column.options ?? []).map((value) => ({
            value,
            label: value,
        }))
    }

    if (props.kind === 'boolean') {
        const [yes, no] = booleanValues(props.engine === 'postgres')

        return [
            {
                value: yes,
                label: 'true',
            },
            {
                value: no,
                label: 'false',
            },
        ]
    }

    return [...counts.value?.keys() ?? []].map((value) => ({
        value,
        label: labels.value[value] ?? '',
    }))
})

const options = computed<Option[]>(() => found.value ?? baseOptions.value)
const allValues = computed(() => baseOptions.value.map((option) => option.value))
const chosen = ref(new Set<string>(current?.operator === 'in'
    ? listOf(current)
    : current?.operator === 'notIn' && props.kind !== 'foreignKey'
        ? (props.column.options ?? booleanValues(props.engine === 'postgres')).filter((value) => ! listOf(current)
            .includes(value))
        : []))
const maxCount = computed(() => Math.max(1, ...counts.value?.values() ?? []))

const counted = (value: string): boolean => counts.value !== null && (found.value === null || counts.value.has(value))

const toggle = (value: string) => {
    const next = new Set(chosen.value)

    if (next.has(value)) {
        next.delete(value)
    } else {
        next.add(value)
    }

    chosen.value = next
}

const chooseAll = (all: boolean) => {
    chosen.value = all ? new Set([...chosen.value, ...options.value.map((option) => option.value)]) : new Set()
}

const loadCounts = async () => {
    try {
        const result = await post<ValueCounts>(`${props.root}/values`, {
            column: props.column.name,
            filters: props.others,
        })
        counts.value = new Map(result.values
            .map((item) => [cellFilterValue(item.value), item.count] as const)
            .filter((item): item is readonly [string, number] => item[0] !== null))

        if (props.foreignKey !== null) {
            const missing = [...counts.value.keys(), ...chosen.value].filter((value) => ! (value in labels.value))
            labels.value = {
                ...labels.value,
                ...await foreignLabels(props.connection, props.foreignKey, [...new Set(missing)]),
            }
        }
    } catch (failure) {
        countError.value = (failure as Error).message
        counts.value = new Map()
    }
}

const loadBounds = async () => {
    try {
        bounds.value = await post<ValueRange>(`${props.root}/range`, {
            column: props.column.name,
            filters: props.others,
        })
    } catch {
        bounds.value = null
    }
}

const boundsText = computed(() => {
    if (bounds.value === null) {
        return ''
    }

    const low = cellFilterValue(bounds.value.min)
    const high = cellFilterValue(bounds.value.max)

    if (low === null || high === null) {
        return 'no values'
    }

    return low === high ? low : `${low} – ${high}`
})

let searchTimer: ReturnType<typeof setTimeout> | null = null

watch(term, (value) => {
    if (searchTimer !== null) {
        clearTimeout(searchTimer)
    }

    if (value.trim() === '' || props.foreignKey === null) {
        found.value = null

        return
    }

    const key = props.foreignKey
    searching.value = true
    searchTimer = setTimeout(async () => {
        try {
            const result = await searchForeign(props.connection, key, value.trim())
            labels.value = {
                ...labels.value,
                ...Object.fromEntries(result.map((option) => [option.value, option.label])),
            }
            found.value = result
        } catch {
            found.value = []
        } finally {
            searching.value = false
        }
    }, 250)
})

const typeLabel = computed(() => props.foreignKey === null
    ? props.column.columnType
    : `→ ${props.foreignKey.referencedTable}`)

const usesList = computed(() => ['enum', 'boolean', 'foreignKey'].includes(props.kind))

const nullFilter = (operator: 'null' | 'notNull'): void => emit('apply', {
    column: props.column.name,
    operator,
}, {})

const usePreset = (id: string) => {
    const dates = presetRange(id, new Date())

    if (dates !== null) {
        emit('apply', dateRangeFilter(props.column.name, dates[0], dates[1], withTime, id), {})
    }
}

const listFilter = (): Filter | null => {
    const values = [...chosen.value]

    if (values.length === 0 || (props.kind !== 'foreignKey' && values.length === allValues.value.length)) {
        return null
    }

    const excluded = allValues.value.filter((value) => ! chosen.value.has(value))

    return props.kind === 'enum' && excluded.length < values.length
        ? {
            column: props.column.name,
            operator: 'notIn',
            value: excluded,
        }
        : {
            column: props.column.name,
            operator: 'in',
            value: values,
        }
}

const rangeFilter = (): Filter | null => {
    const low = from.value.trim()
    const high = to.value.trim()
    const name = props.column.name

    if (low === '' && high === '') {
        return null
    }

    if (low !== '' && high !== '') {
        if (props.kind === 'date') {
            return dateRangeFilter(name, low, high, withTime)
        }

        return low === high
            ? {
                column: name,
                operator: 'eq',
                value: low,
            }
            : {
                column: name,
                operator: 'between',
                value: [low, high],
            }
    }

    return low === ''
        ? {
            column: name,
            operator: 'lte',
            value: props.kind === 'date' && withTime ? `${high} 23:59:59.999999` : high,
        }
        : {
            column: name,
            operator: 'gte',
            value: low,
        }
}

const apply = () => {
    if (usesList.value) {
        emit('apply', listFilter(), labels.value)

        return
    }

    if (props.kind === 'number' || props.kind === 'date') {
        emit('apply', rangeFilter(), {})

        return
    }

    emit('apply', text.value === ''
        ? null
        : {
            column: props.column.name,
            operator: textOperator.value,
            value: text.value,
        }, {})
}

const onEnter = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement).tagName === 'INPUT') {
        apply()
    }
}

onMounted(() => {
    if (usesList.value) {
        void loadCounts()
    }

    if (props.kind === 'number') {
        void loadBounds()
    }
})
</script>

<template>
    <div class="column-filter" @keydown.enter="onEnter">
        <div class="head">
            <span class="name mono">{{ props.column.name }}</span>
            <span class="type mono">{{ typeLabel }}</span>
        </div>
        <div class="actions">
            <button type="button" :class="{ on: props.sorted === 'asc' }" @click="emit('sort', 'asc')">
                <ArrowUp class="icon-sm" />Ascending
            </button>
            <button type="button" :class="{ on: props.sorted === 'desc' }" @click="emit('sort', 'desc')">
                <ArrowDown class="icon-sm" />Descending
            </button>
            <button v-if="props.hideable" type="button" @click="emit('hide')">
                <EyeOff class="icon-sm" />Hide
            </button>
        </div>

        <div v-if="usesList" class="body">
            <label v-if="props.foreignKey" class="search">
                <Search class="icon-sm faint" />
                <input
                    v-model="term"
                    class="search-input"
                    :placeholder="`Search ${props.foreignKey.referencedTable}…`"
                    data-autofocus
                >
            </label>
            <div class="label-row">
                <span>{{ found ? `Matching ${props.foreignKey?.referencedTable}` : 'Show only' }}</span>
                <span class="links">
                    <button type="button" @click="chooseAll(true)">All</button>
                    <button type="button" @click="chooseAll(false)">None</button>
                </span>
            </div>
            <div class="options">
                <label v-for="option in options" :key="option.value" class="option">
                    <input type="checkbox" :checked="chosen.has(option.value)" @change="toggle(option.value)">
                    <span class="option-label">
                        <template v-if="props.kind === 'foreignKey'">
                            <span>{{ option.label || '—' }}</span>
                            <span class="mono faint">#{{ option.value }}</span>
                        </template>
                        <span v-else class="mono">{{ option.label }}</span>
                    </span>
                    <span v-if="counted(option.value)" class="count">{{ counts?.get(option.value) ?? 0 }}</span>
                    <span
                        v-if="counted(option.value)"
                        class="bar"
                        :style="{ width: `${Math.round(((counts?.get(option.value) ?? 0) / maxCount) * 36)}px` }"
                    />
                </label>
                <p v-if="! counts && ! found" class="note">Counting values…</p>
                <p v-else-if="searching" class="note">Searching…</p>
                <p v-else-if="options.length === 0" class="note">
                    {{ found ? 'Nothing matches' : 'No values in the rows that match the other filters' }}
                </p>
            </div>
            <p v-if="countError" class="note error">Counts are not available: {{ countError }}</p>
            <p v-else-if="counts && ! found && props.kind === 'foreignKey'" class="note">
                Most frequent values among rows that match the other filters. Search to find others.
            </p>
        </div>

        <div v-else-if="props.kind === 'date'" class="body">
            <div class="presets">
                <button
                    v-for="preset in datePresets"
                    :key="preset.id"
                    type="button"
                    :class="{ on: props.filter?.preset === preset.id }"
                    @click="usePreset(preset.id)"
                >
                    {{ preset.label }}
                </button>
            </div>
            <div class="label-row"><span>Custom range</span></div>
            <div class="range">
                <input v-model="from" type="date" class="input" aria-label="From">
                <span class="faint">–</span>
                <input v-model="to" type="date" class="input" aria-label="To">
            </div>
        </div>

        <div v-else-if="props.kind === 'number'" class="body">
            <div class="label-row">
                <span>Range</span>
                <span
                    v-if="boundsText"
                    class="bounds mono"
                    title="Smallest and largest value in the rows that match the other filters"
                >{{ boundsText }}</span>
            </div>
            <div class="range">
                <input
                    v-model="from"
                    class="input mono"
                    inputmode="decimal"
                    placeholder="from"
                    aria-label="From"
                    data-autofocus
                >
                <span class="faint">–</span>
                <input v-model="to" class="input mono" inputmode="decimal" placeholder="to" aria-label="To">
            </div>
        </div>

        <div v-else-if="props.kind === 'text'" class="body">
            <div class="operators">
                <button
                    v-for="operator in textOperators"
                    :key="operator"
                    type="button"
                    :class="{ on: textOperator === operator }"
                    @click="textOperator = operator"
                >
                    {{ textLabels[operator] }}
                </button>
            </div>
            <input v-model="text" class="input mono" placeholder="value" aria-label="Value" data-autofocus>
        </div>

        <div v-if="props.column.nullable" class="body nulls">
            <button
                type="button"
                :class="{ on: props.filter?.operator === 'null' }"
                @click="nullFilter('null')"
            >
                Only empty (NULL)
            </button>
            <button
                type="button"
                :class="{ on: props.filter?.operator === 'notNull' }"
                @click="nullFilter('notNull')"
            >
                Only filled
            </button>
        </div>

        <div v-if="props.kind !== 'other'" class="foot">
            <button v-if="props.filter" type="button" class="btn ghost" @click="emit('apply', null, {})">
                Clear filter
            </button>
            <span class="spacer" />
            <button type="button" class="btn primary" @click="apply">Apply</button>
        </div>
        <div v-else-if="props.filter" class="foot">
            <button type="button" class="btn ghost" @click="emit('apply', null, {})">Clear filter</button>
        </div>
    </div>
</template>

<style scoped>
.head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 10px 12px 8px;
    border-bottom: 1px solid var(--border);
}

.name {
    font-weight: 600;
}

.type {
    overflow: hidden;
    color: var(--faint);
    font-size: 11.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.actions {
    display: flex;
    gap: 2px;
    padding: 4px;
    border-bottom: 1px solid var(--border);
}

.actions button,
.presets button,
.operators button,
.nulls button,
.links button {
    border: none;
    background: transparent;
    color: var(--text-2);
}

.actions button {
    display: inline-flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 6px;
    border-radius: 6px;
    font-size: 12.5px;
}

.actions button:hover,
.actions button:focus-visible {
    outline: none;
    background: var(--hover);
    color: var(--text);
}

.actions button.on {
    color: var(--accent-text);
}

.body {
    padding: 10px 12px;
}

.body + .body {
    padding-top: 0;
}

.label-row {
    display: flex;
    justify-content: space-between;
    margin-bottom: 6px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
}

.bounds {
    overflow: hidden;
    margin-left: 12px;
    color: var(--faint);
    font-weight: 400;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.links {
    display: flex;
    gap: 10px;
}

.links button {
    padding: 0;
    color: var(--accent-text);
    font-size: 12px;
}

.search {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    margin-bottom: 8px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
}

.search:focus-within {
    border-color: var(--accent);
}

.search-input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
    font-size: 13px;
}

.options {
    max-height: 240px;
    margin: 0 -6px;
    overflow-y: auto;
}

.option {
    display: flex;
    align-items: center;
    gap: 9px;
    min-height: 32px;
    padding: 4px 6px;
    border-radius: 6px;
    cursor: pointer;
}

.option:hover {
    background: var(--hover);
}

.option input {
    margin: 0;
    accent-color: var(--accent);
}

.option-label {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: baseline;
    gap: 6px;
    overflow: hidden;
    white-space: nowrap;
}

.option-label > span:first-child {
    overflow: hidden;
    text-overflow: ellipsis;
}

.count {
    color: var(--faint);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.bar {
    flex: none;
    height: 4px;
    min-width: 2px;
    border-radius: 2px;
    background: var(--accent);
    opacity: 0.35;
}

.note {
    margin: 6px 0 0;
    color: var(--faint);
    font-size: 12px;
}

.note.error {
    color: var(--error-text);
}

.presets {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    margin-bottom: 10px;
}

.presets button,
.operators button {
    min-height: 30px;
    padding: 5px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 12.5px;
    text-align: left;
}

.presets button:hover,
.operators button:hover {
    background: var(--hover);
}

.presets button.on,
.operators button.on {
    border-color: transparent;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
}

.operators {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 8px;
}

.range {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 6px;
}

.input {
    width: 100%;
}

.nulls {
    display: flex;
    gap: 6px;
}

.nulls button {
    flex: 1;
    min-height: 30px;
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    color: var(--muted);
    font-size: 12.5px;
}

.nulls button.on {
    border-style: solid;
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
}

.foot {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 9px 12px;
    border-top: 1px solid var(--border);
}

.spacer {
    flex: 1;
}
</style>
