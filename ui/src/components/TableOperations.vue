<script setup lang="ts">
import { ChevronDown, CircleAlert, CircleCheck, Info, Wrench } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { base, get, post, type EngineKind, type TableStructure } from '../api'
import { askConfirmation } from '../confirm'
import type { StructureChange } from './StructureDialog.vue'

type Action = 'check' | 'analyze' | 'optimize' | 'repair' | 'vacuum' | 'reindex'

type Collation = {
    name: string
    charset: string
    isDefault: boolean
}

type Result = {
    action: Action
    sql: string
    messages: Array<{
        level: 'info' | 'warning' | 'error'
        text: string
    }>
}

const props = defineProps<{
    connection: string
    database: string
    table: string
    structure: TableStructure
    engine: EngineKind
    writable: boolean
}>()

const emit = defineEmits<{
    change: [change: StructureChange]
}>()

const heavy: Action[] = ['optimize', 'repair', 'vacuum', 'reindex']

const descriptions: Record<Action, string> = {
    check: 'Look for errors in the table and its indexes',
    analyze: 'Refresh index statistics for the query planner',
    optimize: 'Rebuild the table to reclaim space and defragment indexes',
    repair: 'Fix a damaged MyISAM or Aria table',
    vacuum: props.engine === 'sqlite'
        ? 'Rebuild the whole database file to reclaim space'
        : 'Reclaim space from deleted rows and refresh statistics',
    reindex: 'Rebuild every index of the table',
}

const mariadb = props.engine === 'mariadb'
const root = `${base(props.connection, props.database)}/tables/${encodeURIComponent(props.table)}`
const actions = ref<Action[]>([])
const engines = ref<string[]>([])
const collations = ref<Collation[]>([])
const storage = ref('')
const collation = ref('')
const comment = ref('')
const nextId = ref('')
const running = ref<Action | null>(null)
const result = ref<Result | null>(null)
const error = ref<string | null>(null)

const charsets = computed(() => [...new Set(collations.value.map((item) => item.charset))].sort()
    .map((charset) => ({
        charset,
        items: collations.value.filter((item) => item.charset === charset),
    })))
const hasOptions = computed(() => props.engine !== 'sqlite' && props.structure.table.type === 'table')

const reset = () => {
    storage.value = props.structure.table.engine ?? ''
    collation.value = props.structure.table.collation ?? ''
    comment.value = props.structure.table.comment
    nextId.value = props.structure.table.autoIncrement === null ? '' : String(props.structure.table.autoIncrement)
}

watch(() => props.structure, reset)

const apply = (change: StructureChange) => emit('change', change)

const run = async (action: Action) => {
    error.value = null

    if (heavy.includes(action)) {
        const answer = await askConfirmation({
            title: `Run ${action.toUpperCase()} on ${props.table}?`,
            message: `${descriptions[action]}. The table can be locked while it runs.`,
            action: 'Run',
        })

        if (answer === null) {
            return
        }
    }

    running.value = action

    try {
        const response = await post<Omit<Result, 'action'>>(`${root}/maintenance`, {
            action,
            confirmed: true,
        })
        result.value = {
            action,
            ...response,
        }
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        running.value = null
    }
}

onMounted(async () => {
    reset()

    try {
        actions.value = await get<Action[]>(`${root}/maintenance`)

        if (mariadb && props.writable) {
            [engines.value, collations.value] = await Promise.all([
                get<string[]>(`/api/c/${props.connection}/storage-engines`),
                get<Collation[]>(`/api/c/${props.connection}/collations`),
            ])
        }
    } catch (failure) {
        error.value = (failure as Error).message
    }
})
</script>

<template>
    <div class="card">
        <div class="card-head"><h3>Operations</h3></div>
        <div class="operations" :class="{ single: ! (hasOptions && writable) }">
            <section v-if="hasOptions && writable" class="options">
                <h4>Table options</h4>
                <form
                    v-if="mariadb"
                    class="option"
                    @submit.prevent="apply({ operation: 'changeEngine', engine: storage })"
                >
                    <span class="label">Storage engine</span>
                    <span class="select">
                        <select v-model="storage" aria-label="Storage engine">
                            <option v-for="item in engines" :key="item" :value="item">{{ item }}</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <button class="btn" :disabled="storage === (structure.table.engine ?? '')">Apply</button>
                </form>
                <form
                    v-if="mariadb"
                    class="option"
                    @submit.prevent="apply({ operation: 'convertCollation', collation })"
                >
                    <span class="label">Collation</span>
                    <span class="select">
                        <select v-model="collation" aria-label="Collation">
                            <optgroup v-for="group in charsets" :key="group.charset" :label="group.charset">
                                <option v-for="item in group.items" :key="item.name" :value="item.name">
                                    {{ item.name }}
                                </option>
                            </optgroup>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <button class="btn" :disabled="collation === (structure.table.collation ?? '')">Convert</button>
                </form>
                <form
                    v-if="mariadb && structure.table.autoIncrement !== null"
                    class="option"
                    @submit.prevent="apply({ operation: 'setAutoIncrement', value: Number(nextId) })"
                >
                    <span class="label">Next AUTO_INCREMENT</span>
                    <input v-model="nextId" class="input mono" type="number" min="1" aria-label="Next AUTO_INCREMENT">
                    <button class="btn" :disabled="nextId === String(structure.table.autoIncrement) || nextId === ''">
                        Apply
                    </button>
                </form>
                <form class="option" @submit.prevent="apply({ operation: 'setTableComment', comment })">
                    <span class="label">Comment</span>
                    <input v-model="comment" class="input" placeholder="No comment" aria-label="Table comment">
                    <button class="btn" :disabled="comment === structure.table.comment">Apply</button>
                </form>
                <p v-if="mariadb" class="faint small">
                    Changing the engine or converting the collation rewrites the whole table.
                </p>
            </section>

            <section class="maintenance">
                <h4>Maintenance</h4>
                <div class="actions">
                    <button
                        v-for="action in actions"
                        :key="action"
                        class="action"
                        :disabled="running !== null || (action !== 'check' && ! writable)"
                        @click="run(action)"
                    >
                        <span class="action-name">
                            <span v-if="running === action" class="spinner" />
                            <Wrench v-else class="icon-sm" />
                            {{ action.toUpperCase() }}
                        </span>
                        <span class="action-text">{{ descriptions[action] }}</span>
                    </button>
                </div>
                <div v-if="result" class="result">
                    <code class="mono">{{ result.sql }}</code>
                    <ul>
                        <li v-for="(message, index) in result.messages" :key="index" :class="message.level">
                            <CircleAlert v-if="message.level === 'error'" class="icon-sm" />
                            <CircleAlert v-else-if="message.level === 'warning'" class="icon-sm" />
                            <CircleCheck v-else-if="message.text === 'OK' || message.text === 'ok'" class="icon-sm" />
                            <Info v-else class="icon-sm" />
                            {{ message.text }}
                        </li>
                    </ul>
                </div>
                <div v-if="error" class="callout error">{{ error }}</div>
            </section>
        </div>
    </div>
</template>

<style scoped>
.operations {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.operations.single {
    grid-template-columns: minmax(0, 1fr);
}

section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px;
}

.options {
    border-right: 1px solid var(--border);
}

h4 {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

.option {
    display: grid;
    grid-template-columns: 150px minmax(0, 1fr) 84px;
    align-items: center;
    gap: 10px;
}

.option .btn {
    justify-content: center;
}

.option .select select {
    width: 100%;
}

.label {
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 600;
}

.small {
    margin: 0;
    font-size: 12px;
}

.actions {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 8px;
}

.action {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    color: var(--text);
    text-align: left;
    cursor: pointer;
}

.action:hover:not(:disabled) {
    border-color: var(--accent);
    background: var(--accent-soft);
}

.action:disabled {
    opacity: 0.55;
    cursor: default;
}

.action-name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 600;
}

.action-text {
    color: var(--muted);
    font-size: 12px;
}

.result {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--surface-2);
}

.result code {
    color: var(--muted);
    font-size: 11.5px;
}

.result ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.result li {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
}

.result li.warning {
    color: var(--warning-text);
}

.result li.error {
    color: var(--error-text);
}

@media (width <= 1100px) {
    .operations {
        grid-template-columns: minmax(0, 1fr);
    }

    .options {
        border-right: none;
        border-bottom: 1px solid var(--border);
    }
}

@media (width <= 560px) {
    .option {
        grid-template-columns: minmax(0, 1fr) auto;
        row-gap: 6px;
    }

    .option .label {
        grid-column: 1 / 3;
    }
}
</style>
