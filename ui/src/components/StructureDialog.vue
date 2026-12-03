<script setup lang="ts">
import { ChevronDown, Columns3, KeyRound, Link2, X } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { Column, EngineKind, TableStructure, TableSummary } from '../api'
import { defaultKindOf, isAutoIncrement, unquote } from '../columnSpec'
import { columnTypes } from '../columnTypes'

export type StructureChange = Record<string, unknown> & {
    operation: string
}

const props = defineProps<{
    mode: 'addColumn' | 'modifyColumn' | 'addIndex' | 'addForeignKey'
    structure: TableStructure
    column: Column | null
    tables: TableSummary[]
    engine: EngineKind
}>()

const emit = defineEmits<{
    close: []
    submit: [change: StructureChange]
}>()

const postgres = props.engine === 'postgres'
const sqlite = props.engine === 'sqlite'
const typeSuggestions = columnTypes[props.engine]

const editing = props.column
const name = ref(editing?.name ?? '')
const type = ref(editing?.columnType ?? 'varchar(255)')
const nullable = ref(editing?.nullable ?? true)
const kind = ref(defaultKindOf(editing?.defaultValue ?? null))
const value = ref(kind.value === 'null' ? '' : unquote(editing?.defaultValue ?? null))
const autoIncrement = ref(editing !== null && isAutoIncrement(editing))
const comment = ref(editing?.comment ?? '')
const previous = props.structure.columns.findIndex((item) => item.name === editing?.name)
const after = ref<string | null>(editing === null
    ? props.structure.columns.at(-1)?.name ?? null
    : previous <= 0 ? '' : props.structure.columns[previous - 1].name)
const indexColumns = ref<string[]>([])
const indexKind = ref<'index' | 'unique' | 'fulltext'>('index')
const keyColumn = ref(props.structure.columns[0]?.name ?? '')
const referencedTable = ref('')
const referencedColumn = ref('id')
const onDelete = ref('RESTRICT')
const onUpdate = ref('CASCADE')
const tableName = props.structure.table.name
const schema = props.structure.table.schema
const localName = schema !== null && tableName.startsWith(`${schema}.`) ? tableName.slice(schema.length + 1) : tableName
const nameLimit = postgres ? 63 : 64
const indexName = computed(() => `${localName}_${indexColumns.value.join('_')}`.slice(0, nameLimit))
const keyName = computed(() => `${localName}_${keyColumn.value}_fk`.slice(0, nameLimit))
const titles = {
    addColumn: 'Add column',
    modifyColumn: `Edit column ${editing?.name ?? ''}`,
    addIndex: 'Add index',
    addForeignKey: 'Add foreign key',
}
const valid = computed(() => {
    if (props.mode === 'addIndex') {
        return indexColumns.value.length > 0
    }

    if (props.mode === 'addForeignKey') {
        return keyColumn.value !== '' && referencedTable.value !== '' && referencedColumn.value !== ''
    }

    return name.value.trim() !== '' && type.value.trim() !== ''
})

const toggleIndexColumn = (column: string) => {
    indexColumns.value = indexColumns.value.includes(column)
        ? indexColumns.value.filter((item) => item !== column)
        : [...indexColumns.value, column]
}

const submit = () => {
    if (! valid.value) {
        return
    }

    if (props.mode === 'addIndex') {
        emit('submit', {
            operation: 'addIndex',
            name: indexName.value,
            columns: indexColumns.value,
            kind: indexKind.value,
        })

        return
    }

    if (props.mode === 'addForeignKey') {
        emit('submit', {
            operation: 'addForeignKey',
            name: keyName.value,
            columns: [keyColumn.value],
            referencedTable: referencedTable.value,
            referencedColumns: [referencedColumn.value],
            onDelete: onDelete.value,
            onUpdate: onUpdate.value,
        })

        return
    }

    const column = {
        name: name.value.trim(),
        type: type.value.trim(),
        nullable: nullable.value,
        defaultKind: kind.value,
        defaultValue: value.value,
        autoIncrement: autoIncrement.value,
        comment: comment.value,
        after: after.value,
    }
    emit('submit', props.mode === 'addColumn'
        ? {
            operation: 'addColumn',
            column,
        }
        : {
            operation: 'modifyColumn',
            original: editing?.name ?? '',
            column,
        })
}
</script>

<template>
    <div class="overlay" @click.self="emit('close')">
        <form class="dialog" @submit.prevent="submit" @keydown.esc="emit('close')">
            <div class="dialog-head">
                <span class="dialog-icon">
                    <KeyRound v-if="mode === 'addIndex'" class="icon" />
                    <Link2 v-else-if="mode === 'addForeignKey'" class="icon" />
                    <Columns3 v-else class="icon" />
                </span>
                <div>
                    <h3>{{ titles[mode] }}</h3>
                    <p
                        class="muted small"
                    >
                        Table <span class="mono">{{ tableName }}</span> · you will see the SQL first
                    </p>
                </div>
                <span class="spacer" />
                <button
                    type="button"
                    class="btn ghost icon-only"
                    title="Close"
                    @click="emit('close')"
                >
                    <X class="icon-sm" />
                </button>
            </div>

            <template v-if="mode === 'addColumn' || mode === 'modifyColumn'">
                <div class="grid-2">
                    <label class="field">
                        <span class="label">Name</span>
                        <input v-model="name" class="input mono" autocomplete="off" spellcheck="false">
                    </label>
                    <label class="field">
                        <span class="label">Type</span>
                        <input
                            v-model="type"
                            class="input mono"
                            list="column-types"
                            autocomplete="off"
                            spellcheck="false"
                        >
                        <datalist id="column-types">
                            <option v-for="item in typeSuggestions" :key="item" :value="item" />
                        </datalist>
                    </label>
                </div>
                <div class="grid-2">
                    <label class="field">
                        <span class="label">Default</span>
                        <span class="select">
                            <select v-model="kind">
                                <option value="none">No default</option>
                                <option value="null">NULL</option>
                                <option value="value">Value</option>
                                <option value="expression">Expression (CURRENT_TIMESTAMP…)</option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                    <label class="field">
                        <span class="label">{{ kind === 'expression' ? 'Expression' : 'Value' }}</span>
                        <input v-model="value" class="input mono" :disabled="kind === 'none' || kind === 'null'">
                    </label>
                </div>
                <div :class="{ 'grid-2': props.engine === 'mariadb' }">
                    <label v-if="! postgres" class="field">
                        <span class="label">Position</span>
                        <span class="select">
                            <select v-model="after">
                                <option value="">First</option>
                                <option
                                    v-for="item in structure.columns.filter((other) => other.name !== editing?.name)"
                                    :key="item.name"
                                    :value="item.name"
                                >
                                    After {{ item.name }}
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                    <label v-if="! sqlite" class="field">
                        <span class="label">Comment</span>
                        <input v-model="comment" class="input">
                    </label>
                </div>
                <div class="switches">
                    <label
                        class="switch"
                    >
                        <input v-model="nullable" type="checkbox"><span class="track" />Nullable
                    </label>
                    <label
                        v-if="! sqlite"
                        class="switch"
                    >
                        <input v-model="autoIncrement" type="checkbox"><span class="track" />
                        {{ postgres ? 'Identity (generated by default)' : 'Auto increment' }}
                    </label>
                </div>
            </template>

            <template v-if="mode === 'addIndex'">
                <div class="field">
                    <span class="label">Columns in order</span>
                    <div class="chips">
                        <button
                            v-for="item in structure.columns"
                            :key="item.name"
                            type="button"
                            class="chip"
                            :class="{ on: indexColumns.includes(item.name) }"
                            @click="toggleIndexColumn(item.name)"
                        >
                            <span v-if="indexColumns.includes(item.name)" class="order">
                                {{ indexColumns.indexOf(item.name) + 1 }}
                            </span>
                            {{ item.name }}
                        </button>
                    </div>
                </div>
                <div class="segmented">
                    <button
                        type="button"
                        :class="{ active: indexKind === 'index' }"
                        @click="indexKind = 'index'"
                    >
                        Index
                    </button>
                    <button
                        type="button"
                        :class="{ active: indexKind === 'unique' }"
                        @click="indexKind = 'unique'"
                    >
                        Unique
                    </button>
                    <button
                        v-if="props.engine === 'mariadb'"
                        type="button"
                        :class="{ active: indexKind === 'fulltext' }"
                        @click="indexKind = 'fulltext'"
                    >
                        Fulltext
                    </button>
                </div>
                <p class="faint small">Name: <span class="mono">{{ indexName }}</span></p>
            </template>

            <template v-if="mode === 'addForeignKey'">
                <div class="grid-2">
                    <label class="field">
                        <span class="label">Column</span>
                        <span class="select">
                            <select v-model="keyColumn">
                                <option
                                    v-for="item in structure.columns"
                                    :key="item.name"
                                    :value="item.name"
                                >
                                    {{ item.name }}
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                    <label class="field">
                        <span class="label">References table</span>
                        <span class="select">
                            <select v-model="referencedTable">
                                <option value="" disabled>Choose…</option>
                                <option
                                    v-for="item in tables"
                                    :key="item.name"
                                    :value="item.name"
                                >
                                    {{ item.name }}
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                </div>
                <div class="grid-3">
                    <label class="field">
                        <span class="label">Referenced column</span>
                        <input v-model="referencedColumn" class="input mono">
                    </label>
                    <label class="field">
                        <span class="label">On delete</span>
                        <span class="select">
                            <select v-model="onDelete">
                                <option
                                    v-for="item in ['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION']"
                                    :key="item"
                                >
                                    {{ item }}
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                    <label class="field">
                        <span class="label">On update</span>
                        <span class="select">
                            <select v-model="onUpdate">
                                <option
                                    v-for="item in ['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION']"
                                    :key="item"
                                >
                                    {{ item }}
                                </option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                    </label>
                </div>
                <p class="faint small">Name: <span class="mono">{{ keyName }}</span></p>
            </template>

            <div class="actions">
                <button type="button" class="btn" @click="emit('close')">Cancel</button>
                <button type="submit" class="btn primary" :disabled="! valid">Review SQL</button>
            </div>
        </form>
    </div>
</template>

<style scoped>
.overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    padding: 24px;
    background: rgb(10 10 14 / 0.45);
    backdrop-filter: blur(2px);
}

.dialog {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: min(600px, 100%);
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.dialog-head {
    display: flex;
    align-items: flex-start;
    gap: 12px;
}

.dialog-head p {
    margin: 2px 0 0;
}

.dialog-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex-shrink: 0;
}

h3 {
    font-size: 15px;
    font-weight: 650;
}

.small {
    font-size: 12.5px;
}

.grid-2,
.grid-3 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
}

.grid-3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.field .select select {
    width: 100%;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.switches {
    display: flex;
    gap: 20px;
}

.segmented {
    align-self: flex-start;
}

.chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text-2);
}

.chip.on {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
}

.order {
    display: grid;
    place-items: center;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--accent);
    color: #fff;
    font-size: 10px;
}

.actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

@media (width <= 560px) {
    .grid-2,
    .grid-3 {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
