<script setup lang="ts">
import {
    Blocks,
    ChevronDown,
    CircleAlert,
    Clock,
    CodeXml,
    Eye,
    EyeOff,
    Pencil,
    Plus,
    Search,
    SquareFunction,
    Trash2,
    Zap,
} from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { base, get, post, type DbObject, type ObjectKind, type Relations } from '../api'
import SqlEditor from '../components/SqlEditor.vue'
import { askConfirmation } from '../confirm'
import { engineOf } from '../state'

const props = defineProps<{
    writable: boolean
}>()

const route = useRoute()
const connection = String(route.params.connection)
const database = String(route.params.database)
const root = base(connection, database)
const engine = engineOf(connection)

const labels: Record<ObjectKind, string> = {
    view: 'Views',
    trigger: 'Triggers',
    procedure: 'Procedures',
    function: 'Functions',
    event: 'Events',
}

const singular: Record<ObjectKind, string> = {
    view: 'view',
    trigger: 'trigger',
    procedure: 'procedure',
    function: 'function',
    event: 'event',
}

const icons = {
    view: Eye,
    trigger: Zap,
    procedure: Blocks,
    function: SquareFunction,
    event: Clock,
}

const kinds = ref<ObjectKind[]>([])
const objects = ref<DbObject[] | null>(null)
const notes = ref<string[]>([])
const loadFailed = ref(false)
const schema = ref<Record<string, string[]>>({})
const filter = ref('')
const selectedId = ref<string | null>(null)
const editing = ref<{
    mode: 'create' | 'replace'
    kind: ObjectKind
    sql: string
} | null>(null)
const creating = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)

const idOf = (item: DbObject): string => `${item.kind}:${item.key}`
const selected = computed(() => objects.value?.find((item) => idOf(item) === selectedId.value) ?? null)
const groups = computed(() => kinds.value.map((kind) => ({
    kind,
    items: (objects.value ?? []).filter((item) => item.kind === kind && `${item.name} ${item.table ?? ''}`
        .toLowerCase().includes(filter.value.trim().toLowerCase())),
    total: (objects.value ?? []).filter((item) => item.kind === kind).length,
})))
const shownCount = computed(() => groups.value.reduce((sum, group) => sum + group.items.length, 0))

const firstTable = (): string => Object.keys(schema.value)[0] ?? 'table_name'

const template = (kind: ObjectKind): string => {
    const table = firstTable()
    const templates: Record<string, Partial<Record<ObjectKind, string>>> = {
        mariadb: {
            view: `CREATE VIEW new_view AS\nSELECT *\nFROM \`${table}\``,
            trigger: `CREATE TRIGGER new_trigger\nBEFORE INSERT ON \`${table}\`\nFOR EACH ROW\nBEGIN\n`
                + '    -- SET NEW.column_name = ...;\nEND',
            procedure: `CREATE PROCEDURE new_procedure()\nBEGIN\n    SELECT COUNT(*) FROM \`${table}\`;\nEND`,
            function: 'CREATE FUNCTION new_function(value INT) RETURNS INT\nDETERMINISTIC\nRETURN value * 2',
            event: 'CREATE EVENT new_event\nON SCHEDULE EVERY 1 DAY\nDO\n'
                + `    DELETE FROM \`${table}\` WHERE created_at < NOW() - INTERVAL 30 DAY`,
        },
        postgres: {
            view: `CREATE VIEW new_view AS\nSELECT *\nFROM "${table}"`,
            trigger: `CREATE TRIGGER new_trigger\nBEFORE UPDATE ON "${table}"\nFOR EACH ROW EXECUTE FUNCTION `
                + 'trigger_function()',
            procedure: 'CREATE PROCEDURE new_procedure()\nLANGUAGE plpgsql\nAS $$\nBEGIN\n'
                + '    RAISE NOTICE \'done\';\nEND\n$$',
            function: 'CREATE FUNCTION new_function(value integer) RETURNS integer\nLANGUAGE sql\nIMMUTABLE\n'
                + 'RETURN value * 2',
        },
        sqlite: {
            view: `CREATE VIEW new_view AS\nSELECT *\nFROM "${table}"`,
            trigger: `CREATE TRIGGER new_trigger\nAFTER INSERT ON "${table}"\nBEGIN\n    SELECT 1;\nEND`,
        },
    }

    return templates[engine][kind] ?? ''
}

const load = async (select: string | null = selectedId.value) => {
    try {
        const response = await get<{
            kinds: ObjectKind[]
            objects: DbObject[]
            notes: string[]
        }>(`${root}/objects`)
        kinds.value = response.kinds
        objects.value = response.objects
        notes.value = response.notes
        loadFailed.value = false

        const first = response.kinds.flatMap((kind) => response.objects.filter((item) => item.kind === kind))[0]

        selectedId.value = response.objects.some((item) => idOf(item) === select)
            ? select
            : first === undefined ? null : idOf(first)
    } catch (failure) {
        loadFailed.value = objects.value === null
        error.value = (failure as Error).message
    }
}

const choose = (item: DbObject) => {
    if (editing.value !== null) {
        return
    }

    selectedId.value = idOf(item)
    error.value = null
}

const startCreate = (kind: ObjectKind) => {
    creating.value = false
    error.value = null
    editing.value = {
        mode: 'create',
        kind,
        sql: template(kind),
    }
}

const startEdit = () => {
    if (selected.value === null || selected.value.sql === null) {
        return
    }

    error.value = null
    editing.value = {
        mode: 'replace',
        kind: selected.value.kind,
        sql: selected.value.sql,
    }
}

const change = () => {
    const current = editing.value

    if (current === null) {
        return null
    }

    return current.mode === 'create'
        ? {
            action: 'create',
            kind: current.kind,
            sql: current.sql,
        }
        : {
            action: 'replace',
            kind: current.kind,
            key: selected.value?.key ?? '',
            sql: current.sql,
        }
}

const nameIn = (sql: string, kind: ObjectKind): string | null => {
    const match = new RegExp(`\\b${kind}\\s+(?:if\\s+not\\s+exists\\s+)?([\`"]?)([^\`"\\s(]+)\\1`, 'i').exec(sql)

    return match === null ? null : match[2].split('.').at(-1) ?? null
}

const save = async () => {
    const request = change()
    const current = editing.value

    if (request === null || current === null || busy.value) {
        return
    }

    busy.value = true
    error.value = null

    try {
        const plan = await post<{
            sql: string
            statements: string[]
        }>(`${root}/objects`, {
            change: request,
            preview: true,
        })
        const answer = await askConfirmation({
            title: current.mode === 'create'
                ? `Create the ${singular[current.kind]}?`
                : `Replace ${selected.value?.name}?`,
            message: current.mode === 'create'
                ? ''
                : plan.statements.length === 1
                    ? 'The definition is replaced in place, so objects that use it keep working.'
                    : 'The old definition is dropped and the new one is created.',
            code: plan.sql,
            action: 'Run',
        })

        if (answer === null) {
            return
        }

        await post(`${root}/objects`, {
            change: request,
            confirmed: true,
        })
        editing.value = null

        const name = nameIn(current.sql, current.kind)
        await load(null)

        const created = objects.value?.find((item) => item.kind === current.kind && item.name.split('.').at(-1)
            === name)

        if (created !== undefined) {
            selectedId.value = idOf(created)
        }
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const remove = async () => {
    const item = selected.value

    if (item === null) {
        return
    }

    error.value = null

    try {
        const answer = await askConfirmation({
            title: `Delete ${singular[item.kind]} ${item.name}?`,
            message: 'The definition is removed from the database. Data in tables stays.',
            code: item.dropSql,
            action: 'Delete',
            expected: item.name,
        })

        if (answer === null) {
            return
        }

        await post(`${root}/objects`, {
            change: {
                action: 'drop',
                kind: item.kind,
                key: item.key,
            },
            confirmText: answer,
        })
        await load(null)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

onMounted(async () => {
    await load()

    try {
        const relations = await get<Relations>(`${root}/relations`)
        schema.value = Object.fromEntries(relations.tables.map((table) => [table.name, table.columns]))
    } catch {
        schema.value = {}
    }
})
</script>

<template>
    <div class="page">
        <div v-if="notes.length > 0" class="callout info">
            <CircleAlert class="icon" />
            <div>
                <strong>This user does not see every object</strong>
                <ul class="notes">
                    <li v-for="note in notes" :key="note">{{ note }}</li>
                </ul>
            </div>
        </div>
        <div class="objects">
            <div class="card list-card">
                <div class="card-head">
                    <h3>Objects</h3>
                    <span class="badge">{{ objects?.length ?? 0 }}</span>
                    <span class="spacer" />
                    <div v-if="props.writable && kinds.length > 0" class="menu-wrap">
                        <button class="btn" :disabled="editing !== null" @click="creating = ! creating">
                            <Plus class="icon-sm" />New<ChevronDown class="icon-sm" />
                        </button>
                        <div v-if="creating" class="menu" @mouseleave="creating = false">
                            <button v-for="kind in kinds" :key="kind" @click="startCreate(kind)">
                                <component :is="icons[kind]" class="icon-sm" />{{ singular[kind] }}
                            </button>
                        </div>
                    </div>
                </div>
                <div class="list-filter">
                    <label class="search-field">
                        <Search class="icon-sm icon" />
                        <input v-model="filter" class="input" placeholder="Filter by name or table">
                    </label>
                </div>
                <div v-if="objects === null && loadFailed" class="empty-state">
                    <span class="empty-icon"><CircleAlert class="icon" /></span>
                    <h3>Objects could not be loaded</h3>
                    <p>The reason is shown below the list.</p>
                </div>
                <div v-else-if="objects === null" class="card-body skeletons">
                    <div v-for="index in 5" :key="index" class="skeleton" />
                </div>
                <div v-else-if="objects.length === 0" class="empty-state">
                    <span class="empty-icon"><CodeXml class="icon" /></span>
                    <h3>No objects yet</h3>
                    <p>This database has no {{ kinds.map((kind) => labels[kind].toLowerCase()).join(', ') }}.</p>
                </div>
                <div v-else-if="shownCount === 0" class="empty-state">
                    <span class="empty-icon"><Search class="icon" /></span>
                    <h3>No object matches</h3>
                    <p>Try a shorter filter.</p>
                </div>
                <nav v-else class="groups">
                    <template v-for="group in groups" :key="group.kind">
                        <section v-if="group.items.length > 0">
                            <h4>
                                <component :is="icons[group.kind]" class="icon-sm" />
                                {{ labels[group.kind] }}
                                <span class="faint">{{ group.total }}</span>
                            </h4>
                            <button
                                v-for="item in group.items"
                                :key="idOf(item)"
                                class="item"
                                :class="{ active: idOf(item) === selectedId && editing?.mode !== 'create' }"
                                :disabled="editing !== null && idOf(item) !== selectedId"
                                @click="choose(item)"
                            >
                                <span class="item-name mono">{{ item.name }}</span>
                                <span class="item-detail">
                                    <template v-if="item.table">on {{ item.table }}</template>
                                    <template v-if="item.table && item.detail"> · </template>
                                    {{ item.detail }}
                                </span>
                            </button>
                        </section>
                    </template>
                </nav>
            </div>

            <div class="card detail-card">
                <template v-if="editing">
                    <div class="card-head">
                        <span class="kind-icon"><component :is="icons[editing.kind]" class="icon-sm" /></span>
                        <h3 v-if="editing.mode === 'create'">New {{ singular[editing.kind] }}</h3>
                        <h3 v-else>Edit <span class="mono">{{ selected?.name }}</span></h3>
                        <span class="spacer" />
                        <button class="btn" :disabled="busy" @click="editing = null; error = null">Cancel</button>
                        <button class="btn primary" :disabled="busy || editing.sql.trim() === ''" @click="save">
                            Review SQL
                        </button>
                    </div>
                    <div class="editor">
                        <SqlEditor v-model="editing.sql" :schema="schema" @run="save" />
                    </div>
                    <p class="hint faint">
                        Write one CREATE {{ singular[editing.kind].toUpperCase() }} statement.
                        <template v-if="editing.mode === 'replace' && engine === 'sqlite'">
                            Saving drops the current definition and creates this one.
                        </template>
                        <template v-else-if="editing.mode === 'replace'">
                            Saving replaces the current definition in place.
                        </template>
                    </p>
                </template>
                <template v-else-if="selected">
                    <div class="card-head">
                        <span class="kind-icon"><component :is="icons[selected.kind]" class="icon-sm" /></span>
                        <div class="title">
                            <h3 class="mono">{{ selected.name }}</h3>
                            <p class="faint small">
                                {{ singular[selected.kind] }}
                                <template v-if="selected.table"> on {{ selected.table }}</template>
                                <template v-if="selected.detail"> · {{ selected.detail }}</template>
                            </p>
                        </div>
                        <span class="spacer" />
                        <template v-if="props.writable">
                            <button v-if="selected.sql !== null" class="btn" @click="startEdit">
                                <Pencil class="icon-sm" />Edit
                            </button>
                            <button class="btn danger" @click="remove"><Trash2 class="icon-sm" />Delete</button>
                        </template>
                    </div>
                    <pre v-if="selected.sql !== null" class="code-block mono definition">{{ selected.sql }}</pre>
                    <div v-else class="empty-state">
                        <span class="empty-icon"><EyeOff class="icon" /></span>
                        <h3>Definition hidden</h3>
                        <p>{{ selected.hiddenBecause }}</p>
                    </div>
                </template>
                <div v-else class="empty-state">
                    <span class="empty-icon"><CodeXml class="icon" /></span>
                    <h3>Nothing selected</h3>
                    <p v-if="props.writable && kinds.length > 0">Choose an object or create a new one.</p>
                    <p v-else>Choose an object to see its definition.</p>
                </div>
            </div>
        </div>
        <div v-if="error" class="callout error">{{ error }}</div>
    </div>
</template>

<style scoped>
.objects {
    display: grid;
    grid-template-columns: minmax(260px, 320px) minmax(0, 1fr);
    gap: 16px;
    align-items: start;
}

.list-card {
    position: sticky;
    top: 16px;
}

.list-filter {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
}

.list-filter .search-field {
    width: 100%;
}

.list-filter .input {
    width: 100%;
}

.groups {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-height: calc(100vh - 300px);
    padding: 10px 8px 12px;
    overflow: auto;
}

h4 {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 4px;
    padding: 0 8px;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
}

.item {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    width: 100%;
    padding: 6px 8px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
}

.item:hover:not(:disabled) {
    background: var(--hover);
}

.item.active {
    background: var(--accent-soft);
}

.item.active .item-name {
    color: var(--accent-text);
}

.item:disabled {
    opacity: 0.5;
    cursor: default;
}

.item-name {
    max-width: 100%;
    overflow: hidden;
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.item-detail {
    max-width: 100%;
    overflow: hidden;
    color: var(--faint);
    font-size: 11.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.detail-card {
    min-width: 0;
}

.kind-icon {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex-shrink: 0;
}

.title {
    min-width: 0;
}

.title h3 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.title p {
    margin: 1px 0 0;
}

.small {
    font-size: 12px;
}

.definition {
    max-height: calc(100vh - 300px);
    margin: 16px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
}

.editor {
    padding: 16px 16px 0;
}

.hint {
    margin: 8px 16px 16px;
    font-size: 12px;
}

.notes {
    margin: 4px 0 0;
    padding-left: 18px;
}

.menu-wrap {
    position: relative;
}

.menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    min-width: 170px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font-size: 13px;
    text-align: left;
    text-transform: capitalize;
    cursor: pointer;
}

.menu button:hover {
    background: var(--hover);
}

@media (width <= 900px) {
    .objects {
        grid-template-columns: minmax(0, 1fr);
    }

    .list-card {
        position: static;
    }

    .groups {
        max-height: 320px;
    }
}
</style>
