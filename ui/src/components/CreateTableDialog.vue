<script setup lang="ts">
import { ArrowLeft, Plus, Table2, Trash2, X } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref } from 'vue'
import { base, post, type EngineKind } from '../api'
import { columnTypes } from '../columnTypes'

type DraftColumn = {
    key: number
    name: string
    type: string
    nullable: boolean
    defaultValue: string
    primary: boolean
    autoIncrement: boolean
}

const props = defineProps<{
    connection: string
    database: string
    engine: EngineKind
}>()

const emit = defineEmits<{
    close: []
    created: [name: string]
}>()

const expressions = new RegExp('^(current_timestamp(\\(\\d?\\))?|localtimestamp|current_date|current_time|now\\(\\)'
    + '|uuid\\(\\)|curdate\\(\\)|gen_random_uuid\\(\\)|true|false)$', 'i')

const idTypes: Record<EngineKind, string> = {
    mariadb: 'int unsigned',
    postgres: 'bigint',
    sqlite: 'integer',
}

const typeSuggestions = columnTypes[props.engine]
const incrementLabel = props.engine === 'postgres' ? 'Identity' : 'Auto increment'
let nextKey = 0

const draft = (values: Partial<DraftColumn>): DraftColumn => ({
    key: nextKey++,
    name: '',
    type: 'varchar(255)',
    nullable: true,
    defaultValue: '',
    primary: false,
    autoIncrement: false,
    ...values,
})

const name = ref('')
const columns = ref<DraftColumn[]>([
    draft({
        name: 'id',
        type: idTypes[props.engine],
        nullable: false,
        primary: true,
        autoIncrement: true,
    }),
    draft({}),
])
const sql = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const list = ref<HTMLElement | null>(null)
const nameInput = ref<HTMLInputElement | null>(null)

const named = computed(() => columns.value.filter((column) => column.name.trim() !== ''))
const valid = computed(() => name.value.trim() !== '' && named.value.length > 0
    && named.value.every((column) => column.type.trim() !== ''))

const defaultOf = (value: string) => {
    const trimmed = value.trim()

    if (trimmed === '') {
        return {
            defaultKind: 'none',
            defaultValue: '',
        }
    }

    if (/^null$/i.test(trimmed)) {
        return {
            defaultKind: 'null',
            defaultValue: '',
        }
    }

    return {
        defaultKind: expressions.test(trimmed) ? 'expression' : 'value',
        defaultValue: value,
    }
}

const request = () => ({
    name: name.value.trim(),
    columns: named.value.map((column) => ({
        name: column.name.trim(),
        type: column.type.trim(),
        nullable: column.nullable && ! column.primary,
        ...defaultOf(column.defaultValue),
        autoIncrement: column.autoIncrement,
        comment: '',
        after: null,
    })),
    primaryKey: named.value.filter((column) => column.primary).map((column) => column.name.trim()),
})

const addColumn = async () => {
    columns.value.push(draft({}))
    await nextTick()
    list.value?.querySelector<HTMLInputElement>('.column-row:last-child input')?.focus()
}

const removeColumn = (key: number) => {
    columns.value = columns.value.filter((column) => column.key !== key)
}

const toggleIncrement = (column: DraftColumn) => {
    column.autoIncrement = ! column.autoIncrement

    if (column.autoIncrement) {
        column.primary = true
        column.nullable = false

        for (const other of columns.value) {
            if (other.key !== column.key) {
                other.autoIncrement = false
            }
        }
    }
}

const togglePrimary = (column: DraftColumn) => {
    column.primary = ! column.primary

    if (column.primary) {
        column.nullable = false
    } else {
        column.autoIncrement = false
    }
}

const send = async <T>(body: Record<string, unknown>): Promise<T> => post<T>(
    `${base(props.connection, props.database)}/create-table`,
    {
        table: request(),
        ...body,
    },
)

const review = async () => {
    if (! valid.value || busy.value) {
        return
    }

    busy.value = true
    error.value = null

    try {
        sql.value = (await send<{
            sql: string
        }>({
            preview: true,
        })).sql
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const create = async () => {
    busy.value = true
    error.value = null

    try {
        await send({
            confirmed: true,
        })
        emit('created', name.value.trim())
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

onMounted(() => nameInput.value?.focus())
</script>

<template>
    <div class="overlay" @click.self="emit('close')">
        <form class="dialog" @submit.prevent="sql === null ? review() : create()" @keydown.esc="emit('close')">
            <div class="dialog-head">
                <span class="dialog-icon"><Table2 class="icon" /></span>
                <div>
                    <h3>New table</h3>
                    <p class="muted small">
                        Database <span class="mono">{{ database }}</span> · you will see the SQL first
                    </p>
                </div>
                <span class="spacer" />
                <button type="button" class="btn ghost icon-only" title="Close" @click="emit('close')">
                    <X class="icon-sm" />
                </button>
            </div>

            <template v-if="sql === null">
                <label class="field name-field">
                    <span class="label">Table name</span>
                    <input
                        ref="nameInput"
                        v-model="name"
                        class="input mono"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="e.g. invoices"
                    >
                </label>

                <div class="field">
                    <span class="label">Columns</span>
                    <div ref="list" class="columns">
                        <div class="column-row head">
                            <span>Name</span>
                            <span>Type</span>
                            <span>Default</span>
                            <span class="flag">Null</span>
                            <span class="flag">Primary</span>
                            <span class="flag">{{ incrementLabel }}</span>
                            <span />
                        </div>
                        <div v-for="column in columns" :key="column.key" class="column-row">
                            <input
                                v-model="column.name"
                                class="input mono"
                                autocomplete="off"
                                spellcheck="false"
                                placeholder="column_name"
                                aria-label="Column name"
                            >
                            <input
                                v-model="column.type"
                                class="input mono"
                                list="create-column-types"
                                autocomplete="off"
                                spellcheck="false"
                                aria-label="Column type"
                            >
                            <input
                                v-model="column.defaultValue"
                                class="input mono"
                                autocomplete="off"
                                spellcheck="false"
                                placeholder="none"
                                aria-label="Default value"
                                title="A value, NULL, or an expression such as CURRENT_TIMESTAMP"
                            >
                            <span class="flag">
                                <input
                                    v-model="column.nullable"
                                    type="checkbox"
                                    :disabled="column.primary"
                                    aria-label="Nullable"
                                >
                                <span class="flag-label">Null</span>
                            </span>
                            <span class="flag">
                                <input
                                    type="checkbox"
                                    :checked="column.primary"
                                    aria-label="Primary key"
                                    @change="togglePrimary(column)"
                                >
                                <span class="flag-label">Primary</span>
                            </span>
                            <span class="flag">
                                <input
                                    type="checkbox"
                                    :checked="column.autoIncrement"
                                    :aria-label="incrementLabel"
                                    @change="toggleIncrement(column)"
                                >
                                <span class="flag-label">{{ incrementLabel }}</span>
                            </span>
                            <button
                                type="button"
                                class="btn ghost icon-only remove"
                                title="Remove the column"
                                :disabled="columns.length === 1"
                                @click="removeColumn(column.key)"
                            >
                                <Trash2 class="icon-sm" />
                            </button>
                        </div>
                    </div>
                    <datalist id="create-column-types">
                        <option v-for="item in typeSuggestions" :key="item" :value="item" />
                    </datalist>
                    <button type="button" class="btn ghost add" @click="addColumn">
                        <Plus class="icon-sm" />Add column
                    </button>
                </div>
            </template>

            <template v-else>
                <p class="muted small">This statement creates the table. Nothing has run yet.</p>
                <pre class="code-block mono">{{ sql }}</pre>
            </template>

            <div v-if="error" class="callout error">{{ error }}</div>

            <div class="actions">
                <button v-if="sql !== null" type="button" class="btn" :disabled="busy" @click="sql = null">
                    <ArrowLeft class="icon-sm" />Back
                </button>
                <span class="spacer" />
                <button type="button" class="btn" @click="emit('close')">Cancel</button>
                <button v-if="sql === null" type="submit" class="btn primary" :disabled="! valid || busy">
                    Review SQL
                </button>
                <button v-else type="submit" class="btn primary" :disabled="busy">Create table</button>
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
    width: min(860px, 100%);
    max-height: calc(100vh - 48px);
    padding: 20px;
    overflow: auto;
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

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.name-field {
    max-width: 320px;
}

.label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.columns {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.column-row {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.1fr) minmax(0, 1fr) 44px 56px 92px 32px;
    align-items: center;
    gap: 8px;
}

.column-row.head {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
}

.flag {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
}

.flag-label {
    display: none;
}

.remove:not(:disabled):hover {
    color: var(--error-text);
}

.add {
    align-self: flex-start;
}

.actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.spacer {
    flex: 1;
}

@media (width <= 760px) {
    .column-row {
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) 36px 44px 64px 32px;
        gap: 6px;
    }
}

@media (width <= 560px) {
    .columns {
        gap: 8px;
    }

    .column-row.head {
        display: none;
    }

    .column-row {
        grid-template-columns: repeat(3, minmax(0, 1fr)) 32px;
        padding: 10px;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
    }

    .column-row > :nth-child(1) {
        grid-column: 1 / 4;
    }

    .column-row > :nth-child(2) {
        grid-column: 1 / 3;
        grid-row: 2;
    }

    .column-row > :nth-child(3) {
        grid-column: 3 / 5;
        grid-row: 2;
    }

    .column-row > :nth-child(7) {
        grid-column: 4;
        grid-row: 1;
    }

    .flag {
        justify-content: flex-start;
        grid-row: 3;
    }

    .flag-label {
        display: inline;
        color: var(--text-2);
        font-size: 12.5px;
    }
}
</style>
