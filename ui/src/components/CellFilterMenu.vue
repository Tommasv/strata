<script setup lang="ts">
import { ArrowRight, ClipboardCopy, Code2, Pencil } from 'lucide-vue-next'
import { computed } from 'vue'
import type { CellValue, Filter } from '../api'
import { cellFilterValue, dateRangeFilter, type FilterKind } from '../filters'

const props = defineProps<{
    column: string
    kind: FilterKind
    value: CellValue
    nullable: boolean
    withTime: boolean
    label: string | null
    editable: boolean
}>()

const emit = defineEmits<{
    filter: [filter: Filter]
    contains: [value: string]
    copy: []
    copyCondition: []
    follow: []
    edit: []
}>()

type Item = {
    glyph: string
    text: string
    detail: string
    filter: Filter | null
}

const shown = computed(() => {
    if (props.value === null) {
        return 'NULL'
    }

    return cellFilterValue(props.value) ?? 'binary value'
})

const items = computed<Item[]>(() => {
    const column = props.column
    const value = cellFilterValue(props.value)
    const item = (glyph: string, text: string, filter: Filter | null, detail = ''): Item => ({
        glyph,
        text,
        detail,
        filter,
    })
    const compare = (operator: string): Filter => ({
        column,
        operator,
        value: value ?? '',
    })

    if (props.value === null) {
        return [
            item('∅', 'Only empty (NULL)', {
                column,
                operator: 'null',
            }),
            item('≠', 'Exclude empty', {
                column,
                operator: 'notNull',
            }),
        ]
    }

    if (value === null) {
        return []
    }

    const list: Item[] = []

    if (props.kind === 'enum' || props.kind === 'boolean' || props.kind === 'foreignKey') {
        const name = props.label ?? value
        list.push(item('=', `Only ${name}`, {
            column,
            operator: 'in',
            value: [value],
        }), item('≠', `Exclude ${name}`, {
            column,
            operator: 'notIn',
            value: [value],
        }))
    } else if (props.kind === 'date') {
        const day = value.slice(0, 10)
        list.push(
            item('=', 'Same day', dateRangeFilter(column, day, day, props.withTime), day),
            item('>', 'After this', compare('gt')),
            item('<', 'Before this', compare('lt')),
        )
    } else if (props.kind === 'number') {
        list.push(
            item('=', 'Equals', compare('eq'), value),
            item('≠', 'Not equal', compare('neq')),
            item('≥', 'This or more', compare('gte')),
            item('≤', 'This or less', compare('lte')),
        )
    } else {
        list.push(
            item('=', 'Equals this', compare('eq')),
            item('≠', 'Not equal', compare('neq')),
            item('∋', 'Contains…', null),
        )
    }

    if (props.nullable) {
        list.push(item('∅', 'Only empty (NULL)', {
            column,
            operator: 'null',
        }))
    }

    return list
})

const choose = (item: Item) => {
    if (item.filter === null) {
        emit('contains', cellFilterValue(props.value) ?? '')

        return
    }

    emit('filter', item.filter)
}
</script>

<template>
    <div class="cell-menu" role="menu">
        <div class="preview mono" :title="shown">{{ props.column }} = {{ shown }}</div>
        <template v-if="items.length > 0">
            <span class="label">Filter</span>
            <button
                v-for="item in items"
                :key="item.text"
                type="button"
                role="menuitem"
                @click="choose(item)"
            >
                <span class="glyph">{{ item.glyph }}</span>
                <span class="text">{{ item.text }}</span>
                <span v-if="item.detail" class="detail mono">{{ item.detail }}</span>
            </button>
            <span class="separator" />
        </template>
        <button type="button" role="menuitem" @click="emit('copy')">
            <ClipboardCopy class="icon-sm" /><span class="text">Copy value</span>
        </button>
        <button v-if="items.length > 0" type="button" role="menuitem" @click="emit('copyCondition')">
            <Code2 class="icon-sm" /><span class="text">Copy as WHERE condition</span>
        </button>
        <button
            v-if="props.kind === 'foreignKey' && props.value !== null"
            type="button"
            role="menuitem"
            @click="emit('follow')"
        >
            <ArrowRight class="icon-sm" /><span class="text">Open the referenced row</span>
        </button>
        <button v-if="props.editable" type="button" role="menuitem" @click="emit('edit')">
            <Pencil class="icon-sm" /><span class="text">Edit cell</span><span class="kbd">↵</span>
        </button>
    </div>
</template>

<style scoped>
.cell-menu {
    display: flex;
    flex-direction: column;
    padding: 4px;
}

.preview {
    margin: -4px -4px 4px;
    padding: 9px 14px;
    overflow: hidden;
    border-bottom: 1px solid var(--border);
    color: var(--text-2);
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.label {
    padding: 4px 10px 2px;
    color: var(--faint);
    font-size: 11.5px;
    font-weight: 600;
}

button {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 32px;
    padding: 6px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
}

button:hover,
button:focus-visible {
    outline: none;
    background: var(--hover);
    color: var(--text);
}

.glyph {
    width: 16px;
    color: var(--accent-text);
    font-family: var(--mono);
    font-weight: 600;
    text-align: center;
}

.text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.detail {
    max-width: 45%;
    overflow: hidden;
    color: var(--faint);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.separator {
    height: 1px;
    margin: 4px 2px;
    background: var(--border);
}
</style>
