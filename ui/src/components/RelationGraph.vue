<script setup lang="ts">
import dagre from '@dagrejs/dagre'
import { Background } from '@vue-flow/background'
import { Handle, MarkerType, Position, useVueFlow, VueFlow, type Edge, type Node } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import { MiniMap } from '@vue-flow/minimap'
import '@vue-flow/minimap/dist/style.css'
import { ArrowRight, Expand, KeyRound, Link2, Maximize, Minus, Plus, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ForeignKey, Relations } from '../api'
import type { DiagramEdge, DiagramGroup, DiagramGroupLink, DiagramTable } from '../diagramExport'
import type { RelationGroup } from '../relationGroups'
import GroupEdge from './GroupEdge.vue'

const props = withDefaults(defineProps<{
    tables: Relations['tables']
    keys: ForeignKey[]
    focus: string | null
    groups?: RelationGroup[]
    only?: string[] | null
    depth?: number
    search?: string
}>(), {
    search: '',
    groups: () => [],
    only: null,
    depth: 1,
})

const emit = defineEmits<{
    open: [table: string]
    focus: [table: string]
    group: [table: string]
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
const { fitView, zoomIn, zoomOut, edges: flowEdges, findNode, viewport } = useVueFlow(flowId)
const container = ref<HTMLDivElement | null>(null)
const hovered = ref<string | null>(null)
const hoveredLink = ref<string | null>(null)
const pinnedLink = ref<string | null>(null)
const hoveredKey = ref<string | null>(null)
const touched = ref(false)
const rowHeight = 22
const headerHeight = 34
const maxColumns = 10
const compactLimit = 24
const nodeWidth = 230
const compactHeight = 52
const groupPadding = 16
const groupHeader = 66
const groupGap = 56
let observer: ResizeObserver | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null

const fit = () => fitView({
    padding: 0.1,
    maxZoom: 1,
})

const visibleTables = computed(() => {
    if (props.focus === null) {
        const only = props.only === null ? null : new Set(props.only)

        return only === null ? props.tables : props.tables.filter((table) => only.has(table.name))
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
    ? compactHeight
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

const dagreLayout = (data: Map<string, TableNode>, keys: ForeignKey[], margin = 20): Map<string, Point> => {
    const layout = new dagre.graphlib.Graph({
        multigraph: true,
    })
    layout.setGraph({
        rankdir: 'LR',
        nodesep: compact.value ? 14 : 36,
        ranksep: compact.value ? 70 : 120,
        marginx: margin,
        marginy: margin,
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
const allTables = computed(() => props.focus === null && props.only === null && compact.value)
const overview = computed(() => allTables.value && props.groups.length > 0)
const flat = computed(() => allTables.value && props.groups.length === 0)

type GroupBox = {
    group: RelationGroup
    x: number
    y: number
    width: number
    height: number
    positions: Map<string, Point>
}

const gridLayout = (names: string[], aspect = 1): Map<string, Point> => {
    const ratio = aspect * (compactHeight + 14) / (nodeWidth + 24)
    const columns = Math.max(1, Math.round(Math.sqrt(names.length * ratio)))
    const rows = Math.ceil(names.length / columns)

    return new Map(names.map((name, index) => [
        name,
        {
            x: Math.floor(index / rows) * (nodeWidth + 24),
            y: (index % rows) * (compactHeight + 14),
        },
    ]))
}

const groupBox = (group: RelationGroup, data: Map<string, TableNode>, keys: ForeignKey[]): GroupBox => {
    const members = new Map(group.tables.map((name) => [name, data.get(name) as TableNode]))
    const inner = group.linked
        ? dagreLayout(members, keys.filter((key) => members.has(key.table) && members.has(key.referencedTable)), 0)
        : gridLayout(group.tables)
    const left = Math.min(...[...inner.values()].map((point) => point.x))
    const top = Math.min(...[...inner.values()].map((point) => point.y))
    const positions = new Map([...inner.entries()].map(([name, point]) => [
        name,
        {
            x: point.x - left + groupPadding,
            y: point.y - top + groupHeader,
        },
    ]))
    const right = Math.max(...[...positions.values()].map((point) => point.x + nodeWidth))
    const bottom = Math.max(...[...positions.values()].map((point) => point.y + compactHeight))

    return {
        group,
        x: 0,
        y: 0,
        width: Math.max(right + groupPadding, nodeWidth + groupPadding * 2),
        height: bottom + groupPadding,
        positions,
    }
}

const packGroups = (boxes: GroupBox[]): GroupBox[] => {
    const area = boxes.reduce((total, box) => total + (box.width + groupGap) * (box.height + groupGap), 0)
    const rowWidth = Math.max(...boxes.map((box) => box.width), Math.sqrt(area) * 1.6)
    let x = 0
    let y = 0
    let rowHeight = 0

    for (const box of boxes) {
        if (x > 0 && x + box.width > rowWidth) {
            x = 0
            y += rowHeight + groupGap
            rowHeight = 0
        }

        box.x = x
        box.y = y
        x += box.width + groupGap
        rowHeight = Math.max(rowHeight, box.height)
    }

    return boxes
}

const groupOf = computed(() => new Map(props.groups.flatMap((group) => group.tables.map((name) => [name, group]))))

const groupNodeId = (group: RelationGroup) => `group:${group.id}`

const sides = (from: GroupBox, to: GroupBox): [string, string] => {
    const dx = (to.x + to.width / 2) - (from.x + from.width / 2)
    const dy = (to.y + to.height / 2) - (from.y + from.height / 2)

    if (Math.abs(dy) > Math.abs(dx) * 1.5) {
        return dy > 0 ? ['bottom', 'top'] : ['top', 'bottom']
    }

    return dx > 0 ? ['right', 'left'] : ['left', 'right']
}

const overviewGraph = (data: Map<string, TableNode>, keys: ForeignKey[]) => {
    const present = props.groups
        .map((group) => ({
            ...group,
            tables: group.tables.filter((name) => data.has(name)),
        }))
        .filter((group) => group.tables.length > 0)
    const boxes = packGroups(present.map((group) => groupBox(group, data, keys)))
    const boxById = new Map(boxes.map((box) => [box.group.id, box]))
    const nodes: Node[] = []

    for (const box of boxes) {
        nodes.push({
            id: groupNodeId(box.group),
            type: 'cluster',
            position: {
                x: box.x,
                y: box.y,
            },
            data: {
                id: box.group.id,
                label: box.group.label,
                count: box.group.tables.length,
                linked: box.group.linked,
            },
            style: {
                width: `${box.width}px`,
                height: `${box.height}px`,
            },
        })
    }

    for (const box of boxes) {
        for (const [name, position] of box.positions) {
            nodes.push({
                id: name,
                type: 'table',
                position,
                parentNode: groupNodeId(box.group),
                extent: 'parent',
                data: data.get(name),
            })
        }
    }

    const links = new Map<string, {
        from: GroupBox
        to: GroupBox
        count: number
    }>()

    for (const key of keys) {
        const from = groupOf.value.get(key.table)
        const to = groupOf.value.get(key.referencedTable)

        if (from === undefined || to === undefined || from.id === to.id) {
            continue
        }

        const [first, second] = [from.id, to.id].sort()
        const id = `${first}|${second}`
        const link = links.get(id) ?? {
            from: boxById.get(first) as GroupBox,
            to: boxById.get(second) as GroupBox,
            count: 0,
        }
        link.count += 1
        links.set(id, link)
    }

    const groupEdges: Edge[] = [...links.entries()].map(([id, link]) => {
        const [out, into] = sides(link.from, link.to)

        return {
            id: `groups:${id}`,
            source: groupNodeId(link.from.group),
            sourceHandle: `${out}:out`,
            target: groupNodeId(link.to.group),
            targetHandle: `${into}:in`,
            type: 'group',
            class: 'group-edge',
            style: {
                strokeWidth: Math.min(1.5 + Math.log2(link.count), 5),
            },
            data: {
                base: 'group-edge',
                count: link.count,
                keys: keys.filter((key) => {
                    const pair = [groupOf.value.get(key.table)?.id, groupOf.value.get(key.referencedTable)?.id]

                    return pair.includes(link.from.group.id) && pair.includes(link.to.group.id)
                        && pair[0] !== pair[1]
                }).map(keyId),
                from: link.from.group.label,
                to: link.to.group.label,
                title: `${link.count} ${link.count === 1 ? 'key' : 'keys'} between ${link.from.group.label} `
                    + `and ${link.to.group.label}`,
                flowId,
            },
        }
    })

    return {
        nodes,
        groupEdges,
    }
}

const keyId = (key: ForeignKey) => `${key.table}.${key.name}`

const pairCounts = (keys: ForeignKey[]): Map<string, ForeignKey[]> => {
    const pairs = new Map<string, ForeignKey[]>()

    if (props.focus === null) {
        return pairs
    }

    for (const key of keys) {
        const pair = [key.table, key.referencedTable].sort().join('|')
        pairs.set(pair, [...pairs.get(pair) ?? [], key])
    }

    return new Map([...pairs.values()].map((members) => [keyId(members[0]), members]))
}

const graph = computed(() => {
    const data = new Map(visibleTables.value.map((table) => [table.name, nodeData(table)]))
    const visibleKeys = props.keys.filter((key) => data.has(key.table) && data.has(key.referencedTable))
        .filter((key) => ! star.value || key.table === props.focus || key.referencedTable === props.focus)
    const grouped = overview.value ? overviewGraph(data, visibleKeys) : null
    const layout = () => flat.value
        ? gridLayout([...data.keys()].sort((a, b) => a.localeCompare(b)), 1.6)
        : dagreLayout(data, visibleKeys)
    const positions = star.value
        ? starLayout(data, props.focus as string)
        : grouped === null ? layout() : new Map<string, Point>()
    const nodes: Node[] = grouped?.nodes ?? [...data.entries()].map(([name, node]) => ({
        id: name,
        type: 'table',
        position: positions.get(name) as Point,
        data: node,
    }))
    const handle = (table: string, column: string, side: 'in' | 'out') => data.get(table)?.compact
        ? side
        : `${column}:${side}`
    const counted = pairCounts(visibleKeys)
    const edges: Edge[] = visibleKeys.map((key) => {
        const members = counted.get(keyId(key))
        const color = key.inferred ? 'var(--muted)' : 'var(--accent)'
        const cross = grouped !== null
            && groupOf.value.get(key.table)?.id !== groupOf.value.get(key.referencedTable)?.id
        const base = `relation-edge${key.inferred ? ' inferred' : ''}${cross ? ' cross' : ''}`

        return {
            id: keyId(key),
            source: key.table,
            sourceHandle: handle(key.table, key.columns[0], 'out'),
            target: key.referencedTable,
            targetHandle: handle(key.referencedTable, key.referencedColumns[0], 'in'),
            type: members !== undefined ? 'counted' : compact.value ? 'default' : 'smoothstep',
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
                ...members === undefined
                    ? {}
                    : {
                        count: members.length,
                        keys: members.map(keyId),
                        from: key.table,
                        to: key.referencedTable,
                        title: `${members.length} ${members.length === 1 ? 'key' : 'keys'} between ${key.table} `
                            + `and ${key.referencedTable}`,
                        smooth: ! compact.value,
                        anchor: key.referencedTable === props.focus
                            ? 'source'
                            : key.table === props.focus ? 'target' : 'middle',
                        flowId,
                    },
            },
        }
    })

    return {
        nodes,
        edges: [...grouped?.groupEdges ?? [], ...edges],
    }
})

const activeLink = computed(() => hoveredLink.value ?? pinnedLink.value)

const linkKeys = computed(() => {
    if (hoveredKey.value !== null) {
        return new Set([hoveredKey.value])
    }

    const edge = graph.value.edges.find((item) => item.id === activeLink.value)

    return edge === undefined ? null : new Set(edge.data.keys as string[])
})

const related = computed(() => {
    const names = new Set<string>()
    const linked = linkKeys.value

    if (linked !== null) {
        for (const key of props.keys) {
            if (linked.has(keyId(key))) {
                names.add(key.table)
                names.add(key.referencedTable)
            }
        }

        return names
    }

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

const matches = computed(() => {
    const needle = props.search.trim().toLowerCase()

    return needle === '' || props.focus !== null ? null : new Set(visibleTables.value.map((table) => table.name)
        .filter((name) => name.toLowerCase().includes(needle)))
})

watch(matches, (found) => {
    if (found === null || found.size === 0) {
        return
    }

    touched.value = true
    void fitView({
        nodes: [...found],
        padding: 0.3,
        maxZoom: 1,
        duration: 400,
    })
})

const highlighting = computed(() => hovered.value !== null || linkKeys.value !== null)

type EdgeRef = Pick<Edge, 'id' | 'source' | 'target'>

const edgeActive = (edge: EdgeRef): boolean => {
    const linked = linkKeys.value

    if (linked === null) {
        return edge.source === hovered.value || edge.target === hovered.value
    }

    return edge.id === activeLink.value || linked.has(edge.id)
}

const linkState = (edge: EdgeRef): '' | 'active' | 'faded' => {
    if (! highlighting.value) {
        return ''
    }

    return edgeActive(edge) ? 'active' : 'faded'
}

watch([hovered, linkKeys, matches], () => {
    for (const edge of flowEdges.value) {
        const searched = matches.value !== null && ! highlighting.value
        const state = searched
            ? matches.value?.has(edge.source) || matches.value?.has(edge.target) ? 'active' : 'faded'
            : linkState(edge)
        edge.class = `${String(edge.data?.base ?? 'relation-edge')}${state === '' ? '' : ` ${state}`}`
        edge.zIndex = state === 'active' ? 5 : 0
    }
})

const pinnedKeys = computed(() => {
    const edge = graph.value.edges.find((item) => item.id === pinnedLink.value)

    if (edge === undefined) {
        return null
    }

    const ids = new Set(edge.data.keys as string[])

    return {
        from: String(edge.data.from),
        to: String(edge.data.to),
        keys: props.keys.filter((key) => ids.has(keyId(key))),
    }
})

const ruleName = (rule: string) => rule === '' ? 'no action' : rule.toLowerCase()

const ruleTone = (rule: string) => {
    const name = ruleName(rule)

    return name === 'cascade' || name === 'set null' ? name.replace(' ', '-') : ''
}

watch(pinnedLink, () => {
    hoveredKey.value = null
})

const pickLink = (id: string) => {
    pinnedLink.value = pinnedLink.value === id ? null : id
}

const clusterSides = [
    {
        side: 'top',
        position: Position.Top,
    },
    {
        side: 'right',
        position: Position.Right,
    },
    {
        side: 'bottom',
        position: Position.Bottom,
    },
    {
        side: 'left',
        position: Position.Left,
    },
]

const labelScale = computed(() => Math.min(1.8, Math.max(1, 0.5 / viewport.value.zoom)))

const zoom = (direction: 'in' | 'out') => {
    touched.value = true
    void (direction === 'in' ? zoomIn() : zoomOut())
}

const minimapClass = (node: Node) => node.type === 'cluster' ? 'minimap-cluster' : 'minimap-table'

const handleColumn = (handle: string | null | undefined): string => (handle ?? '').replace(/:(in|out)$/, '')

const absolute = (node: Node): Point => {
    const live = findNode(node.id)

    if (live !== undefined) {
        return live.computedPosition
    }

    const parent = graph.value.nodes.find((item) => item.id === node.parentNode)

    return {
        x: node.position.x + (parent?.position.x ?? 0),
        y: node.position.y + (parent?.position.y ?? 0),
    }
}

const diagram = (): {
    tables: DiagramTable[]
    edges: DiagramEdge[]
    groups: DiagramGroup[]
    groupLinks: DiagramGroupLink[]
} => ({
    groups: graph.value.nodes.filter((node) => node.type === 'cluster').map((node) => {
        const position = absolute(node)
        const style = node.style as Record<string, string>

        return {
            id: node.id,
            label: String(node.data.label),
            count: Number(node.data.count),
            x: position.x,
            y: position.y,
            width: Number.parseFloat(style.width),
            height: Number.parseFloat(style.height),
        }
    }),
    groupLinks: graph.value.edges.filter((edge) => edge.data?.base === 'group-edge').map((edge) => ({
        from: edge.source,
        to: edge.target,
        count: Number(edge.data?.count),
    })),
    tables: graph.value.nodes.filter((node) => node.type === 'table').map((node) => {
        const data = node.data as TableNode
        const position = absolute(node)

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
    edges: graph.value.edges.filter((edge) => {
        const base = String(edge.data?.base ?? '')

        return base.startsWith('relation-edge') && ! base.includes('cross')
    }).map((edge) => ({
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
    <div
        ref="container"
        class="relation-graph-wrap"
        :class="{ star, overview, flat, mapped: compact }"
        :style="{ '--label-scale': labelScale }"
    >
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
            @pane-click="pinnedLink = null"
        >
            <Background pattern-color="var(--canvas-dot)" :gap="18" />
            <MiniMap
                v-if="compact && touched"
                position="bottom-left"
                pannable
                zoomable
                :node-class-name="minimapClass"
                :width="180"
                :height="120"
                :node-border-radius="6"
                :mask-stroke-width="0"
                aria-label="Overview of the diagram"
                class="minimap"
            />
            <template v-for="kind in ['group', 'counted']" :key="kind" #[`edge-${kind}`]="edge">
                <GroupEdge
                    v-bind="edge"
                    :state="linkState(edge)"
                    @hover="hoveredLink = $event"
                    @pick="pickLink"
                />
            </template>
            <template #node-cluster="{ data }">
                <div class="cluster" :class="{ unlinked: ! data.linked }">
                    <template v-for="item in clusterSides" :key="item.side">
                        <Handle
                            :id="`${item.side}:in`"
                            type="target"
                            :position="item.position"
                            class="handle"
                        />
                        <Handle
                            :id="`${item.side}:out`"
                            type="source"
                            :position="item.position"
                            class="handle"
                        />
                    </template>
                    <div class="cluster-head">
                        <div class="cluster-title">
                            <span class="cluster-name" :title="data.label">{{ data.label }}</span>
                            <span class="cluster-count">
                                {{ data.count }} {{ data.count === 1 ? 'table' : 'tables' }}
                            </span>
                        </div>
                        <button
                            class="cluster-open"
                            title="Show only this group, with columns"
                            @click.stop="emit('group', data.id)"
                        >
                            <Expand class="icon-xs" />Open group
                        </button>
                    </div>
                </div>
            </template>
            <template #node-table="{ data }">
                <div
                    class="table-node"
                    :class="{
                        focused: data.focused,
                        compact: data.compact,
                        dimmed: highlighting ? ! related.has(data.name) : matches !== null && ! matches.has(data.name),
                        match: ! highlighting && matches !== null && matches.has(data.name),
                        lit: highlighting && hovered !== data.name && related.has(data.name),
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
        <div v-if="pinnedKeys" class="keys-panel">
            <div class="keys-head">
                <div class="keys-title">
                    <span>{{ pinnedKeys.from }} ↔ {{ pinnedKeys.to }}</span>
                    <span class="keys-count">
                        {{ pinnedKeys.keys.length }} {{ pinnedKeys.keys.length === 1 ? 'key' : 'keys' }}
                    </span>
                </div>
                <button class="btn ghost icon-only" title="Close" @click="pinnedLink = null">
                    <X class="icon-sm" />
                </button>
            </div>
            <div class="keys-list">
                <div
                    v-for="key in pinnedKeys.keys"
                    :key="keyId(key)"
                    class="key-card"
                    @mouseenter="hoveredKey = keyId(key)"
                    @mouseleave="hoveredKey = null"
                >
                    <div class="key-ends">
                        <div class="key-end">
                            <button class="key-table" :title="`Open ${key.table}`" @click="emit('open', key.table)">
                                {{ key.table }}
                            </button>
                            <span v-for="column in key.columns" :key="column" class="key-column">
                                <Link2 class="key-icon link-icon" />
                                <span class="key-column-name">{{ column }}</span>
                            </span>
                        </div>
                        <div class="key-arrow">
                            <span class="key-line" :class="{ inferred: key.inferred }" />
                            <ArrowRight class="key-arrow-icon" />
                        </div>
                        <div class="key-end">
                            <button
                                class="key-table"
                                :title="`Open ${key.referencedTable}`"
                                @click="emit('open', key.referencedTable)"
                            >
                                {{ key.referencedTable }}
                            </button>
                            <span v-for="column in key.referencedColumns" :key="column" class="key-column">
                                <KeyRound class="key-icon key-icon-primary" />
                                <span class="key-column-name">{{ column }}</span>
                            </span>
                        </div>
                    </div>
                    <div class="key-meta">
                        <span v-if="key.inferred" class="key-rule">inferred from the column name</span>
                        <template v-else>
                            <span class="key-rule" :class="ruleTone(key.onDelete)">
                                on delete {{ ruleName(key.onDelete) }}
                            </span>
                            <span class="key-rule" :class="ruleTone(key.onUpdate)">
                                on update {{ ruleName(key.onUpdate) }}
                            </span>
                            <span class="key-name" :title="key.name">{{ key.name }}</span>
                        </template>
                    </div>
                </div>
            </div>
        </div>
        <div class="controls">
            <button class="btn ghost icon-only" title="Zoom in" @click="zoom('in')"><Plus class="icon-sm" /></button>
            <button class="btn ghost icon-only" title="Zoom out" @click="zoom('out')"><Minus class="icon-sm" /></button>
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

.mapped .controls {
    bottom: 12px;
}

.cluster {
    width: 100%;
    height: 100%;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: color-mix(in srgb, var(--surface-2) 70%, transparent);
}

.cluster.unlinked {
    border-style: dashed;
    background: transparent;
}

.cluster-head {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 66px;
    padding: 0 12px 0 16px;
}

.cluster-title {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.cluster-name {
    overflow: hidden;
    color: var(--text);
    font-size: calc(20px * var(--label-scale, 1));
    font-weight: 700;
    letter-spacing: -0.01em;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cluster-count {
    color: var(--muted);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
}

.cluster-open {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--accent-text);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
}

.cluster-open:hover {
    border-color: var(--accent);
}

.icon-xs {
    width: 12px;
    height: 12px;
}

.minimap {
    overflow: hidden;
    margin: 12px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
    box-shadow: var(--shadow);
}

.minimap :deep(.minimap-cluster) {
    fill: var(--surface-2);
    stroke: var(--border-strong);
    stroke-width: 6;
}

.minimap :deep(.minimap-table) {
    fill: var(--accent);
    fill-opacity: 0.55;
}

.minimap :deep(.vue-flow__minimap-mask) {
    fill: var(--minimap-mask);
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

.table-node.match {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow-lg);
}

.keys-panel {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 6;
    display: flex;
    flex-direction: column;
    width: min(420px, calc(100% - 24px));
    max-height: calc(100% - 24px);
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
}

.keys-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 8px 10px 14px;
    border-bottom: 1px solid var(--border);
}

.keys-title {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    color: var(--text);
    font-size: 13px;
    font-weight: 650;
}

.keys-count {
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
}

.keys-list {
    overflow-y: auto;
    padding: 8px;
    background: var(--bg);
    border-radius: 0 0 12px 12px;
}

.key-card {
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    transition: border-color 0.12s, background 0.12s;
}

.key-card + .key-card {
    margin-top: 6px;
}

.key-card:hover {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent-soft) 40%, var(--surface));
}

.key-ends {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 44px minmax(0, 1fr);
    align-items: start;
    gap: 6px;
}

.key-end {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.key-table {
    overflow: hidden;
    padding: 0;
    border: none;
    background: none;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 650;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
}

.key-table:hover {
    color: var(--accent-text);
    text-decoration: underline;
}

.key-column {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    align-self: flex-start;
    max-width: 100%;
    overflow: hidden;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--surface-2);
    color: var(--text-2);
    font-family: var(--mono);
    font-size: 11.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.key-column-name {
    overflow: hidden;
    text-overflow: ellipsis;
}

.key-icon {
    width: 11px;
    height: 11px;
    flex-shrink: 0;
}

.key-icon-primary {
    color: var(--warning);
}

.key-arrow {
    display: flex;
    align-items: center;
    height: 100%;
    min-height: 40px;
    padding-top: 22px;
    color: var(--accent);
}

.key-line {
    flex: 1;
    border-top: 2px solid var(--accent);
}

.key-line.inferred {
    border-top-style: dashed;
    border-top-color: var(--muted);
}

.key-arrow-icon {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    margin-left: -6px;
}

.key-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    margin-top: 8px;
}

.key-rule {
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
}

.key-rule.cascade {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.key-rule.set-null {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.key-name {
    overflow: hidden;
    margin-left: auto;
    color: var(--faint);
    font-family: var(--mono);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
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

.overview .relation-graph :deep(.relation-edge.cross:not(.active)) {
    opacity: 0;
}

.flat .relation-graph :deep(.relation-edge:not(.active, .faded)) {
    opacity: 0.3;
}

.relation-graph :deep(.group-edge path.vue-flow__edge-path) {
    stroke: var(--muted);
    stroke-opacity: 0.55;
    transition: opacity 0.12s;
}

.relation-graph :deep(.group-edge.faded) {
    opacity: 0.15;
}

.relation-graph :deep(.group-edge.active path.vue-flow__edge-path) {
    stroke: var(--accent);
    stroke-opacity: 0.8;
}

.relation-graph :deep(.vue-flow__edge-labels) {
    z-index: 1000;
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
