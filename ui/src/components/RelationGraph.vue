<script setup lang="ts">
import dagre from '@dagrejs/dagre'
import { Background } from '@vue-flow/background'
import { Handle, MarkerType, Position, useVueFlow, VueFlow, type Edge, type Node } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import { KeyRound, Link2, Maximize, Minus, Plus } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ForeignKey, Relations } from '../api'
import type { DiagramEdge, DiagramTable } from '../diagramExport'

const props = withDefaults(defineProps<{
    tables: Relations['tables']
    keys: ForeignKey[]
    focus: string | null
    depth?: number
}>(), {
    depth: 1,
})

const emit = defineEmits<{
    open: [table: string]
    focus: [table: string]
}>()

type TableNode = {
    name: string
    columns: Array<{
        name: string
        primary: boolean
        foreign: boolean
        referenced: boolean
    }>
    hidden: number
    focused: boolean
    compact: boolean
    outgoing: number
    incoming: number
}

const flowId = `relations-${Math.random().toString(36).slice(2)}`
const { fitView, zoomIn, zoomOut, edges: flowEdges, findNode } = useVueFlow(flowId)
const container = ref<HTMLDivElement | null>(null)
const hovered = ref<string | null>(null)
const touched = ref(false)
const rowHeight = 22
const headerHeight = 34
const maxColumns = 10
const compactLimit = 24
const nodeWidth = 230
let observer: ResizeObserver | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null

const fit = () => fitView({
    padding: 0.1,
    maxZoom: 1,
})

const visibleTables = computed(() => {
    if (props.focus === null) {
        return props.tables
    }

    const reached = new Set([props.focus])
    let frontier = [props.focus]

    for (let level = 0; level < props.depth; level++) {
        const next: string[] = []

        for (const key of props.keys) {
            for (const [from, to] of [[key.table, key.referencedTable], [key.referencedTable, key.table]]) {
                if (frontier.includes(from) && ! reached.has(to)) {
                    reached.add(to)
                    next.push(to)
                }
            }
        }

        frontier = next
    }

    return props.tables.filter((table) => reached.has(table.name))
})

const compact = computed(() => visibleTables.value.length > compactLimit)

const nodeData = (table: Relations['tables'][number]): TableNode => {
    const outgoing = props.keys.filter((key) => key.table === table.name)
    const incoming = props.keys.filter((key) => key.referencedTable === table.name)
    const foreign = new Set(outgoing.flatMap((key) => key.columns))
    const referenced = new Set(incoming.flatMap((key) => key.referencedColumns))
    const small = compact.value && table.name !== props.focus
    const important = table.columns.filter((column) => table.primaryKey.includes(column) || foreign.has(column)
        || referenced.has(column))
    const rest = table.columns.filter((column) => ! important.includes(column))
    const shown = small ? [] : [...important, ...rest.slice(0, Math.max(0, maxColumns - important.length))]
    const ordered = table.columns.filter((column) => shown.includes(column))

    return {
        name: table.name,
        columns: ordered.map((column) => ({
            name: column,
            primary: table.primaryKey.includes(column),
            foreign: foreign.has(column),
            referenced: referenced.has(column),
        })),
        hidden: table.columns.length - ordered.length,
        focused: table.name === props.focus,
        compact: small,
        outgoing: outgoing.length,
        incoming: incoming.length,
    }
}

const nodeHeight = (node: TableNode) => node.compact
    ? 52
    : headerHeight + node.columns.length * rowHeight + (node.hidden > 0 ? 22 : 8)

type Point = {
    x: number
    y: number
}

const gridPositions = (names: string[], side: -1 | 1, focusWidth: number): Map<string, Point> => {
    const positions = new Map<string, Point>()
    const columns = Math.ceil(names.length / Math.max(8, Math.ceil(Math.sqrt(names.length * 4))))
    const rows = Math.ceil(names.length / Math.max(1, columns))
    const gapX = 50
    const gapY = 14
    const start = side === 1 ? focusWidth / 2 + 160 : -focusWidth / 2 - 160 - nodeWidth

    names.forEach((name, index) => {
        const column = Math.floor(index / rows)
        const row = index % rows
        const inColumn = Math.min(rows, names.length - column * rows)

        positions.set(name, {
            x: start + side * column * (nodeWidth + gapX),
            y: (row - (inColumn - 1) / 2) * (52 + gapY) - 26,
        })
    })

    return positions
}

const starLayout = (data: Map<string, TableNode>, focus: string): Map<string, Point> => {
    const center = data.get(focus) as TableNode
    const referenced = new Set(props.keys.filter((key) => key.table === focus).map((key) => key.referencedTable))
    const others = [...data.keys()].filter((name) => name !== focus).sort((a, b) => a.localeCompare(b))
    const right = others.filter((name) => referenced.has(name))
    const left = others.filter((name) => ! referenced.has(name))

    while (left.length - right.length > 1) {
        right.push(left.pop() as string)
    }

    const positions = new Map([
        ...gridPositions(left, -1, nodeWidth),
        ...gridPositions(right, 1, nodeWidth),
    ])

    positions.set(focus, {
        x: -nodeWidth / 2,
        y: -nodeHeight(center) / 2,
    })

    return positions
}

const dagreLayout = (data: Map<string, TableNode>, keys: ForeignKey[]): Map<string, Point> => {
    const layout = new dagre.graphlib.Graph({
        multigraph: true,
    })
    layout.setGraph({
        rankdir: 'LR',
        nodesep: compact.value ? 14 : 36,
        ranksep: compact.value ? 90 : 120,
        marginx: 20,
        marginy: 20,
    })
    layout.setDefaultEdgeLabel(() => ({}))

    for (const [name, node] of data) {
        layout.setNode(name, {
            width: nodeWidth,
            height: nodeHeight(node),
        })
    }

    for (const key of keys) {
        if (key.table !== key.referencedTable) {
            layout.setEdge(key.table, key.referencedTable, {}, `${key.table}.${key.name}`)
        }
    }

    dagre.layout(layout)

    return new Map([...data.keys()].map((name) => {
        const position = layout.node(name)

        return [
            name,
            {
                x: position.x - position.width / 2,
                y: position.y - position.height / 2,
            },
        ]
    }))
}

const star = computed(() => props.focus !== null && props.depth === 1 && compact.value)
const overview = computed(() => props.focus === null && compact.value)

const overviewLayout = (names: string[]): Map<string, Point> => {
    const sorted = [...names].sort((a, b) => a.localeCompare(b))
    const rows = Math.ceil(Math.sqrt(sorted.length * 2.7))

    return new Map(sorted.map((name, index) => [
        name,
        {
            x: Math.floor(index / rows) * (nodeWidth + 40),
            y: (index % rows) * (52 + 14),
        },
    ]))
}

const graph = computed(() => {
    const data = new Map(visibleTables.value.map((table) => [table.name, nodeData(table)]))
    const visibleKeys = props.keys.filter((key) => data.has(key.table) && data.has(key.referencedTable))
        .filter((key) => ! star.value || key.table === props.focus || key.referencedTable === props.focus)
    const positions = star.value
        ? starLayout(data, props.focus as string)
        : overview.value ? overviewLayout([...data.keys()]) : dagreLayout(data, visibleKeys)
    const nodes: Node[] = [...data.entries()].map(([name, node]) => ({
        id: name,
        type: 'table',
        position: positions.get(name) as Point,
        data: node,
    }))
    const handle = (table: string, column: string, side: 'in' | 'out') => data.get(table)?.compact
        ? side
        : `${column}:${side}`
    const edges: Edge[] = visibleKeys.map((key) => {
        const color = key.inferred ? 'var(--muted)' : 'var(--accent)'
        const base = key.inferred ? 'relation-edge inferred' : 'relation-edge'

        return {
            id: `${key.table}.${key.name}`,
            source: key.table,
            sourceHandle: handle(key.table, key.columns[0], 'out'),
            target: key.referencedTable,
            targetHandle: handle(key.referencedTable, key.referencedColumns[0], 'in'),
            type: compact.value ? 'default' : 'smoothstep',
            pathOptions: {
                borderRadius: 10,
                offset: 18,
            },
            markerEnd: {
                type: MarkerType.ArrowClosed,
                color,
                width: 14,
                height: 14,
            },
            class: base,
            style: {
                stroke: color,
            },
            data: {
                base,
            },
        }
    })

    return {
        nodes,
        edges,
    }
})

const related = computed(() => {
    const names = new Set<string>()

    if (hovered.value === null) {
        return names
    }

    names.add(hovered.value)

    for (const key of props.keys) {
        if (key.table === hovered.value) {
            names.add(key.referencedTable)
        }

        if (key.referencedTable === hovered.value) {
            names.add(key.table)
        }
    }

    return names
})

watch(hovered, (name) => {
    for (const edge of flowEdges.value) {
        const active = edge.source === name || edge.target === name
        const state = name === null ? '' : active ? ' active' : ' faded'
        edge.class = `${String(edge.data?.base ?? 'relation-edge')}${state}`
        edge.zIndex = active ? 5 : 0
    }
})

const handleColumn = (handle: string | null | undefined): string => (handle ?? '').replace(/:(in|out)$/, '')

const diagram = (): {
    tables: DiagramTable[]
    edges: DiagramEdge[]
} => ({
    tables: graph.value.nodes.map((node) => {
        const data = node.data as TableNode
        const position = findNode(node.id)?.position ?? node.position

        return {
            name: data.name,
            x: position.x,
            y: position.y,
            width: nodeWidth,
            height: nodeHeight(data),
            compact: data.compact,
            focused: data.focused,
            columns: data.columns,
            hidden: data.hidden,
            outgoing: data.outgoing,
            incoming: data.incoming,
        }
    }),
    edges: graph.value.edges.map((edge) => ({
        from: edge.source,
        fromColumn: handleColumn(edge.sourceHandle),
        to: edge.target,
        toColumn: handleColumn(edge.targetHandle),
        inferred: String(edge.data?.base ?? '').includes('inferred'),
    })),
})

defineExpose({
    diagram,
})

const scheduleFit = () => {
    if (touched.value) {
        return
    }

    if (resizeTimer !== null) {
        clearTimeout(resizeTimer)
    }

    resizeTimer = setTimeout(() => void fit(), 120)
}

const refit = () => {
    touched.value = false
    void fit()
}

onMounted(() => {
    observer = new ResizeObserver(scheduleFit)
    observer.observe(container.value as HTMLDivElement)
})

onBeforeUnmount(() => {
    observer?.disconnect()

    if (resizeTimer !== null) {
        clearTimeout(resizeTimer)
    }
})
</script>

<template>
    <div ref="container" class="relation-graph-wrap" :class="{ star, overview }">
        <VueFlow
            :id="flowId"
            :nodes="graph.nodes"
            :edges="graph.edges"
            :min-zoom="0.05"
            :max-zoom="1.6"
            :nodes-connectable="false"
            :elements-selectable="false"
            :only-render-visible-elements="graph.nodes.length > 60"
            class="relation-graph"
            @nodes-initialized="fit"
            @move-start="(event) => event.event !== undefined && (touched = true)"
            @node-drag-start="touched = true"
        >
            <Background pattern-color="var(--canvas-dot)" :gap="18" />
            <template #node-table="{ data }">
                <div
                    class="table-node"
                    :class="{
                        focused: data.focused,
                        compact: data.compact,
                        dimmed: hovered !== null && ! related.has(data.name),
                        lit: hovered !== null && hovered !== data.name && related.has(data.name),
                    }"
                    @mouseenter="hovered = data.name"
                    @mouseleave="hovered = null"
                    @dblclick="emit('open', data.name)"
                >
                    <template v-if="data.compact">
                        <Handle id="in" type="target" :position="Position.Left" class="handle" />
                        <div class="node-head compact-head">
                            <span class="node-name" :title="data.name">{{ data.name }}</span>
                            <button class="open" title="Open table" @click.stop="emit('open', data.name)">Open</button>
                        </div>
                        <div class="node-meta">
                            <span title="References other tables">→ {{ data.outgoing }}</span>
                            <span title="Referenced by other tables">← {{ data.incoming }}</span>
                            <span>{{ data.hidden }} columns</span>
                        </div>
                        <Handle id="out" type="source" :position="Position.Right" class="handle" />
                    </template>
                    <template v-else>
                        <div class="node-head">
                            <span class="node-name" :title="data.name">{{ data.name }}</span>
                            <button
                                class="open"
                                title="Open table"
                                @click.stop="emit('open', data.name)"
                            >
                                Open
                            </button>
                        </div>
                        <div
                            v-for="column in data.columns"
                            :key="column.name"
                            class="node-column"
                            :class="{ key: column.primary, foreign: column.foreign }"
                        >
                            <Handle :id="`${column.name}:in`" type="target" :position="Position.Left" class="handle" />
                            <KeyRound v-if="column.primary" class="node-icon key-icon" />
                            <Link2 v-else-if="column.foreign" class="node-icon link-icon" />
                            <span v-else class="node-icon" />
                            <span class="column-name">{{ column.name }}</span>
                            <Handle
                                :id="`${column.name}:out`"
                                type="source"
                                :position="Position.Right"
                                class="handle"
                            />
                        </div>
                        <div v-if="data.hidden > 0" class="node-more">+{{ data.hidden }} more columns</div>
                    </template>
                    <button
                        v-if="! data.focused"
                        class="focus-btn"
                        title="Center the diagram on this table"
                        @click.stop="emit('focus', data.name)"
                    >
                        Focus
                    </button>
                </div>
            </template>
        </VueFlow>
        <div class="controls">
            <button class="btn ghost icon-only" title="Zoom in" @click="zoomIn()"><Plus class="icon-sm" /></button>
            <button class="btn ghost icon-only" title="Zoom out" @click="zoomOut()"><Minus class="icon-sm" /></button>
            <button class="btn ghost icon-only" title="Fit to screen" @click="refit">
                <Maximize class="icon-sm" />
            </button>
        </div>
    </div>
</template>

<style scoped>
.relation-graph-wrap {
    position: relative;
    width: 100%;
    height: 100%;
}

.relation-graph {
    width: 100%;
    height: 100%;
}

.controls {
    position: absolute;
    right: 12px;
    bottom: 12px;
    z-index: 5;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
    box-shadow: var(--shadow);
}

.table-node {
    position: relative;
    width: 230px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow);
    font-size: 12.5px;
    transition: opacity 0.12s, box-shadow 0.12s, border-color 0.12s;
}

.table-node:hover {
    border-color: var(--accent);
    box-shadow: var(--shadow-lg);
}

.table-node.focused {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow);
}

.table-node.lit {
    border-color: var(--accent);
}

.table-node.dimmed {
    opacity: 0.3;
}

.node-head {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 8px 0 12px;
    border-bottom: 1px solid var(--border);
    border-radius: 10px 10px 0 0;
    background: var(--surface-2);
}

.compact-head {
    height: 28px;
    border-bottom: none;
    background: none;
}

.focused .node-head {
    background: var(--accent-soft);
}

.node-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.node-meta {
    display: flex;
    gap: 12px;
    padding: 0 12px 6px;
    color: var(--faint);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.open,
.focus-btn {
    padding: 2px 7px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--surface);
    color: var(--accent-text);
    font-size: 11px;
    font-weight: 600;
    opacity: 0;
    transition: opacity 0.12s;
}

.focus-btn {
    position: absolute;
    top: -12px;
    right: 8px;
    box-shadow: var(--shadow);
}

.table-node:hover .open,
.table-node:hover .focus-btn {
    opacity: 1;
}

.node-column {
    position: relative;
    display: flex;
    align-items: center;
    gap: 7px;
    height: 22px;
    padding: 0 12px;
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text-2);
}

.node-column.key {
    font-weight: 600;
    color: var(--text);
}

.node-column.foreign .column-name {
    color: var(--accent-text);
}

.node-icon {
    width: 12px;
    height: 12px;
    flex-shrink: 0;
}

.key-icon {
    color: var(--warning);
}

.link-icon {
    color: var(--accent);
}

.column-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.node-more {
    padding: 3px 12px 7px;
    color: var(--faint);
    font-size: 11.5px;
}

.handle {
    width: 6px;
    height: 6px;
    min-width: 0;
    min-height: 0;
    border: none;
    background: transparent;
}

.relation-graph :deep(.relation-edge path.vue-flow__edge-path) {
    stroke-width: 1.5;
    transition: opacity 0.12s;
}

.relation-graph :deep(.relation-edge.inferred path.vue-flow__edge-path) {
    stroke-dasharray: 6 5;
}

.star .relation-graph :deep(.relation-edge) {
    opacity: 0.35;
}

.overview .relation-graph :deep(.relation-edge:not(.active)) {
    opacity: 0;
}

.relation-graph :deep(.relation-edge.active) {
    opacity: 1;
}

.relation-graph :deep(.relation-edge.faded) {
    opacity: 0.08;
}

.relation-graph :deep(.relation-edge.active path.vue-flow__edge-path) {
    stroke-width: 2.6;
}
</style>
