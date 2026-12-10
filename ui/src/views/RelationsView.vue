<script setup lang="ts">
import { Boxes, Download, Network, Search } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { base, get, type Relations } from '../api'
import RelationGraph from '../components/RelationGraph.vue'
import { diagramSvg } from '../diagramExport'
import { download, svgToPng } from '../diagramImage'
import { groupTables } from '../relationGroups'

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const relations = ref<Relations | null>(null)
const showInferred = ref(true)
const depth = ref(1)
const query = ref('')
const error = ref<string | null>(null)
const overviewLimit = 24
const graphView = ref<InstanceType<typeof RelationGraph> | null>(null)
const exporting = ref(false)
const groupingKey = 'strata.relations.grouped'

const readGrouping = (): boolean => {
    try {
        return window.localStorage.getItem(groupingKey) !== 'off'
    } catch {
        return true
    }
}

const grouped = ref(readGrouping())

watch(grouped, (value) => {
    try {
        window.localStorage.setItem(groupingKey, value ? 'on' : 'off')
    } catch {
        return
    }
})

const keys = computed(() => (relations.value?.foreignKeys ?? [])
    .filter((key) => showInferred.value || ! key.inferred)
    .filter((key) => key.referencedDatabase === database))
const declared = computed(() => keys.value.filter((key) => ! key.inferred).length)

const degree = computed(() => {
    const counts = new Map<string, number>()

    for (const key of keys.value) {
        counts.set(key.table, (counts.get(key.table) ?? 0) + 1)

        if (key.referencedTable !== key.table) {
            counts.set(key.referencedTable, (counts.get(key.referencedTable) ?? 0) + 1)
        }
    }

    return counts
})

const tableList = computed(() => {
    const needle = query.value.trim().toLowerCase()

    return (relations.value?.tables ?? [])
        .filter((table) => needle === '' || table.name.toLowerCase().includes(needle))
        .map((table) => ({
            name: table.name,
            degree: degree.value.get(table.name) ?? 0,
        }))
        .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name))
})

const groups = computed(() => groupTables((relations.value?.tables ?? []).map((table) => table.name), keys.value))

const groupList = computed(() => {
    const needle = query.value.trim().toLowerCase()

    return groups.value.filter((group) => needle === '' || group.label.toLowerCase().includes(needle)
        || group.tables.some((name) => name.toLowerCase().includes(needle)))
})

const focus = computed(() => typeof route.query.table === 'string' ? route.query.table : null)
const large = computed(() => (relations.value?.tables.length ?? 0) > overviewLimit)

const activeGroup = computed(() => {
    const member = route.query.group

    if (focus.value !== null || typeof member !== 'string') {
        return null
    }

    return groups.value.find((group) => group.tables.includes(member)) ?? null
})

const overviewShown = computed(() => focus.value === null && activeGroup.value === null && large.value)

const setFocus = (table: string | null) => router.replace({
    query: table === null
        ? {}
        : {
            table,
        },
})

const setGroup = (table: string) => router.replace({
    query: {
        group: table,
    },
})

const exportDiagram = async (format: 'svg' | 'png') => {
    const current = graphView.value?.diagram()

    if (current === undefined || current.tables.length === 0) {
        return
    }

    exporting.value = true
    error.value = null

    try {
        const subject = focus.value ?? activeGroup.value?.label ?? null
        const title = `${database} · ${subject ?? 'all tables'}`
        const svg = diagramSvg(title, current.tables, current.edges, current.groups, current.groupLinks)
        const slug = subject === null ? '' : `-${subject.replace(/[^\w.-]+/g, '')}`
        const name = `${database}-relations${slug}.${format}`
        download(format === 'svg' ? new Blob([svg], {
            type: 'image/svg+xml',
        }) : await svgToPng(svg), name)
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        exporting.value = false
    }
}

const open = (table: string) => router.push(`/c/${connection}/db/${database}/t/${table}`)

onMounted(async () => {
    try {
        relations.value = await get<Relations>(`${base(connection, database)}/relations`)
    } catch (failure) {
        error.value = (failure as Error).message
    }
})
</script>

<template>
    <div class="page">
        <div v-if="error" class="callout error">{{ error }}</div>
        <div class="card graph-card">
            <div class="card-head">
                <Network class="icon-sm faint" />
                <h3>Relations</h3>
                <span class="badge accent">{{ declared }} foreign keys</span>
                <span v-if="keys.length > declared" class="badge">{{ keys.length - declared }} inferred</span>
                <span class="spacer" />
                <div v-if="overviewShown" class="segmented" title="How to lay out all tables">
                    <button :class="{ active: grouped }" @click="grouped = true">Grouped</button>
                    <button :class="{ active: ! grouped }" @click="grouped = false">Ungrouped</button>
                </div>
                <div v-if="focus !== null" class="segmented" title="How far from the selected table to go">
                    <button :class="{ active: depth === 1 }" @click="depth = 1">Neighbours</button>
                    <button :class="{ active: depth === 2 }" @click="depth = 2">2 steps</button>
                </div>
                <label class="switch">
                    <input v-model="showInferred" type="checkbox">
                    <span class="track" />
                    Inferred from *_id
                </label>
                <div class="segmented export" title="Download the diagram as it is shown">
                    <button :disabled="exporting || ! relations" @click="exportDiagram('svg')">
                        <Download class="icon-sm" />SVG
                    </button>
                    <button :disabled="exporting || ! relations" @click="exportDiagram('png')">PNG</button>
                </div>
            </div>
            <div class="body">
                <aside class="picker">
                    <div class="picker-search">
                        <Search class="icon-sm faint" />
                        <input v-model="query" type="search" placeholder="Find a table">
                    </div>
                    <div class="picker-list">
                        <button
                            class="picker-item overview"
                            :class="{ active: focus === null && activeGroup === null }"
                            @click="setFocus(null)"
                        >
                            <span class="picker-name">All tables</span>
                            <span class="picker-count">{{ relations?.tables.length ?? 0 }}</span>
                        </button>
                        <template v-if="large && groupList.length > 0">
                            <p class="picker-title">Groups</p>
                            <button
                                v-for="group in groupList"
                                :key="`group:${group.id}`"
                                class="picker-item group-item"
                                :class="{ active: activeGroup?.id === group.id }"
                                :title="group.tables.join(', ')"
                                @click="setGroup(group.id)"
                            >
                                <Boxes class="icon-xs faint" />
                                <span class="picker-name">{{ group.label }}</span>
                                <span class="picker-count">{{ group.tables.length }}</span>
                            </button>
                            <p class="picker-title">Tables</p>
                        </template>
                        <button
                            v-for="table in tableList"
                            :key="table.name"
                            class="picker-item"
                            :class="{ active: focus === table.name }"
                            @click="setFocus(table.name)"
                        >
                            <span class="picker-name mono">{{ table.name }}</span>
                            <span class="picker-count">{{ table.degree }}</span>
                        </button>
                        <p v-if="tableList.length === 0" class="faint small picker-empty">No table matches.</p>
                    </div>
                </aside>
                <div class="canvas">
                    <RelationGraph
                        v-if="relations"
                        ref="graphView"
                        :key="`${focus}:${activeGroup?.id}:${showInferred}:${depth}:${grouped}`"
                        :tables="relations.tables"
                        :keys="keys"
                        :focus="focus"
                        :groups="grouped ? groups : []"
                        :only="activeGroup?.tables ?? null"
                        :depth="depth"
                        :search="query"
                        @open="open"
                        @focus="setFocus"
                        @group="setGroup"
                    />
                </div>
            </div>
            <div class="legend">
                <span><span class="line solid" />foreign key</span>
                <span><span class="line dashed" />inferred from the column name</span>
                <span>arrow points to the referenced table</span>
                <span class="spacer" />
                <span v-if="overviewShown && grouped" class="faint">
                    Tables grouped by their relations · the number on a line counts keys between groups,
                    click it to list them · hover a table to see all its relations
                </span>
                <span v-else-if="overviewShown" class="faint">
                    Hover a table to see its relations · type in Find a table to zoom to it ·
                    double-click to browse it
                </span>
                <span v-else class="faint">
                    Hover to highlight · {{ focus === null ? '' : 'click a number to list the keys · ' }}Focus to
                    center a table · double-click to browse it
                </span>
            </div>
        </div>
    </div>
</template>

<style scoped>
.graph-card {
    overflow: hidden;
}

.graph-card > .card-head {
    flex-wrap: wrap;
    row-gap: 8px;
    min-height: 56px;
}

.graph-card > .card-head .switch {
    white-space: nowrap;
}

.export {
    margin-left: auto;
}

.body {
    display: flex;
    height: calc(100vh - 290px);
    min-height: 460px;
}

.picker {
    display: flex;
    flex-direction: column;
    width: 250px;
    flex-shrink: 0;
    border-right: 1px solid var(--border);
    background: var(--surface);
}

.picker-search {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 10px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
}

.picker-search input {
    flex: 1;
    min-width: 0;
    height: 32px;
    border: none;
    outline: none;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: 13px;
}

.picker-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 6px 8px;
}

.picker-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 30px;
    padding: 0 10px;
    border: none;
    border-radius: 7px;
    background: none;
    color: var(--text-2);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
}

.picker-item:hover {
    background: var(--surface-2);
    color: var(--text);
}

.picker-item.active {
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
}

.picker-item.overview {
    margin-bottom: 4px;
    font-weight: 600;
}

.picker-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.picker-count {
    color: var(--faint);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.picker-title {
    margin: 10px 10px 4px;
    color: var(--faint);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
}

.group-item .picker-name {
    font-weight: 600;
}

.icon-xs {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
}

.picker-empty {
    padding: 8px 10px;
}

.canvas {
    position: relative;
    flex: 1;
    min-width: 0;
    background: var(--bg);
}

.segmented {
    display: inline-flex;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface-2);
}

.segmented button {
    height: 26px;
    padding: 0 10px;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
}

.segmented button.active {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
}

.legend {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 18px;
    padding: 10px 16px;
    border-top: 1px solid var(--border);
    color: var(--text-2);
    font-size: 12px;
}

.legend > span:not(.spacer) {
    display: inline-flex;
    align-items: center;
    gap: 7px;
}

.line {
    width: 24px;
    border-top: 2px solid var(--accent);
}

.line.dashed {
    border-top-style: dashed;
    border-top-color: var(--muted);
}

@media (max-width: 1100px) {
    .picker {
        width: 200px;
    }
}

@media (width <= 900px) {
    .body {
        flex-direction: column;
        height: auto;
        min-height: 0;
    }

    .picker {
        width: auto;
        border-right: none;
        border-bottom: 1px solid var(--border);
    }

    .picker-list {
        display: flex;
        gap: 4px;
        overflow-x: auto;
        overflow-y: hidden;
        padding: 0 10px 10px;
        scrollbar-width: none;
    }

    .picker-item {
        flex-shrink: 0;
        width: auto;
        border: 1px solid var(--border);
        border-radius: 999px;
    }

    .picker-item.overview {
        margin-bottom: 0;
    }

    .picker-title {
        display: none;
    }

    .picker-item.active {
        border-color: transparent;
    }

    .canvas {
        flex: none;
        height: max(360px, calc(100dvh - 330px));
    }
}
</style>
