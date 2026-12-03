<script setup lang="ts">
import { ChartColumn, ChartLine, ChevronDown } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
    axisKind,
    defaultSetup,
    formatTick,
    formatValue,
    maxBars,
    maxSeries,
    niceTicks,
    numberOf,
    numericColumns,
    timeLabels,
    xValue,
    type ChartRow,
    type ChartSetup,
} from '../chart'
import { cell } from '../format'

const props = defineProps<{
    columns: string[]
    rows: ChartRow[]
}>()

type Point = {
    position: number
    label: string
    values: Array<number | null>
}

const wrap = ref<HTMLDivElement | null>(null)
const width = ref(800)
const height = 300
const hovered = ref<number | null>(null)
const setup = ref<ChartSetup | null>(defaultSetup(props.columns, props.rows))
const numeric = computed(() => numericColumns(props.columns, props.rows))
const kind = computed(() => setup.value === null ? 'category' : axisKind(setup.value.x, props.rows))
const series = computed(() => setup.value?.series ?? [])
const colorOf = (name: string) => `var(--series-${numeric.value.indexOf(name) % maxSeries + 1})`
let observer: ResizeObserver | null = null

const points = computed<Point[]>(() => {
    const current = setup.value

    if (current === null) {
        return []
    }

    const rows = current.type === 'bar' ? props.rows.slice(0, maxBars) : props.rows
    const raw = rows.map((row, index) => ({
        position: current.type === 'bar' || kind.value === 'category' ? index : xValue(row[current.x], kind.value),
        label: cell(row[current.x]),
        values: current.series.map((name) => numberOf(row[name])),
    })).filter((point): point is Point => point.position !== null)

    if (current.type === 'line' && kind.value !== 'category') {
        raw.sort((a, b) => a.position - b.position)
    }

    if (kind.value === 'time') {
        const labels = timeLabels(raw.map((point) => point.label))
        raw.forEach((point, index) => {
            point.label = labels[index]
        })
    }

    return raw
})

const ticks = computed(() => {
    const values = points.value.flatMap((point) => point.values).filter((value) => value !== null)

    return values.length === 0 ? [0, 1] : niceTicks(Math.min(...values), Math.max(...values))
})
const compact = computed(() => Math.max(...ticks.value.map(Math.abs)) >= 10000)
const left = computed(() => Math.max(...ticks.value.map((tick) => formatTick(tick, compact.value).length)) * 7 + 14)
const top = 12
const bottom = 30
const right = 16
const plotWidth = computed(() => Math.max(width.value - left.value - right, 40))
const plotHeight = height - top - bottom
const yOf = (value: number) => {
    const low = ticks.value[0]
    const high = ticks.value[ticks.value.length - 1]

    return top + plotHeight * (1 - (value - low) / (high - low))
}

const baseline = computed(() => yOf(0))

const xRange = computed(() => {
    const positions = points.value.map((point) => point.position)

    return {
        low: Math.min(...positions),
        high: Math.max(...positions),
    }
})

const xOf = (point: Point, index: number): number => {
    const count = points.value.length

    if (setup.value?.type === 'bar' || kind.value === 'category') {
        return left.value + plotWidth.value * (index + 0.5) / count
    }

    const { low, high } = xRange.value

    return high === low ? left.value + plotWidth.value / 2 : left.value + plotWidth.value * (point.position - low)
        / (high - low)
}

const lines = computed(() => series.value.map((name, seriesIndex) => {
    let path = ''
    let open = false

    points.value.forEach((point, index) => {
        const value = point.values[seriesIndex]

        if (value === null) {
            open = false

            return
        }

        path += `${open ? 'L' : 'M'} ${xOf(point, index).toFixed(1)} ${yOf(value).toFixed(1)} `
        open = true
    })

    return {
        name,
        path,
    }
}))

const markers = computed(() => points.value.length <= 40)

const band = computed(() => plotWidth.value / Math.max(points.value.length, 1))
const barWidth = computed(() => {
    const count = Math.max(series.value.length, 1)

    return Math.max(2, Math.min(24, (band.value * 0.72 - 2 * (count - 1)) / count))
})

const barPath = (x: number, value: number): string => {
    const end = yOf(value)
    const start = baseline.value
    const w = barWidth.value
    const length = Math.abs(start - end)
    const r = Math.min(4, w / 2, length)

    if (length < 0.5) {
        return ''
    }

    if (end <= start) {
        return `M ${x} ${start} V ${end + r} Q ${x} ${end} ${x + r} ${end} H ${x + w - r} `
            + `Q ${x + w} ${end} ${x + w} ${end + r} V ${start} Z`
    }

    return `M ${x} ${start} V ${end - r} Q ${x} ${end} ${x + r} ${end} H ${x + w - r} `
        + `Q ${x + w} ${end} ${x + w} ${end - r} V ${start} Z`
}

const bars = computed(() => points.value.flatMap((point, index) => {
    const count = series.value.length
    const group = count * barWidth.value + 2 * (count - 1)
    const start = left.value + band.value * index + (band.value - group) / 2

    return series.value.map((name, seriesIndex) => {
        const value = point.values[seriesIndex]

        return {
            key: `${index}:${name}`,
            name,
            path: value === null ? '' : barPath(start + seriesIndex * (barWidth.value + 2), value),
        }
    })
}))

const xLabels = computed(() => {
    const labels = points.value.map((point, index) => ({
        index,
        x: xOf(point, index),
        text: kind.value === 'number' && setup.value?.type === 'line'
            ? formatTick(point.position, Math.abs(point.position) >= 10000)
            : point.label.length > 14 ? `${point.label.slice(0, 13)}…` : point.label,
    }))
    const shown: typeof labels = []

    for (const label of labels) {
        const previous = shown.at(-1)

        if (previous === undefined || label.x - previous.x >= Math.max(84, (previous.text.length + 2) * 6.5)) {
            shown.push(label)
        }
    }

    return shown
})

const hoverPoint = computed(() => hovered.value === null ? null : points.value[hovered.value] ?? null)

const tooltipStyle = computed(() => {
    if (hovered.value === null || hoverPoint.value === null) {
        return {}
    }

    const x = xOf(hoverPoint.value, hovered.value)
    const flip = x > width.value - 200

    return {
        left: flip ? 'auto' : `${x + 12}px`,
        right: flip ? `${width.value - x + 12}px` : 'auto',
        top: `${top}px`,
    }
})

const move = (event: MouseEvent) => {
    const x = event.clientX - (wrap.value?.getBoundingClientRect().left ?? 0)
    let best: number | null = null
    let distance = Number.POSITIVE_INFINITY

    points.value.forEach((point, index) => {
        const gap = Math.abs(xOf(point, index) - x)

        if (gap < distance) {
            distance = gap
            best = index
        }
    })

    hovered.value = best
}

const setType = (type: ChartSetup['type']) => {
    if (setup.value !== null) {
        setup.value = {
            ...setup.value,
            type,
        }
    }
}

const setX = (event: Event) => {
    const x = (event.target as HTMLSelectElement).value

    if (setup.value !== null) {
        setup.value = {
            type: axisKind(x, props.rows) === 'category' ? 'bar' : setup.value.type,
            x,
            series: setup.value.series.filter((name) => name !== x),
        }
    }
}

const toggleSeries = (name: string) => {
    if (setup.value === null) {
        return
    }

    const chosen = setup.value.series.includes(name)
        ? setup.value.series.filter((item) => item !== name)
        : [...setup.value.series, name]

    setup.value = {
        ...setup.value,
        series: numeric.value.filter((column) => chosen.includes(column)),
    }
}

watch(() => [props.columns, props.rows], () => {
    setup.value = defaultSetup(props.columns, props.rows)
})

onMounted(() => {
    observer = new ResizeObserver(([entry]) => {
        width.value = Math.round(entry.contentRect.width)
    })
    observer.observe(wrap.value as HTMLDivElement)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
    <div class="result-chart">
        <div v-if="setup === null" class="callout">
            A chart needs at least one column with numbers besides the one for the horizontal axis.
        </div>
        <template v-else>
            <div class="chart-controls">
                <div class="segmented">
                    <button :class="{ active: setup.type === 'bar' }" @click="setType('bar')">
                        <ChartColumn class="icon-sm" />Bars
                    </button>
                    <button :class="{ active: setup.type === 'line' }" @click="setType('line')">
                        <ChartLine class="icon-sm" />Line
                    </button>
                </div>
                <label class="control">
                    <span class="faint small">Horizontal axis</span>
                    <span class="select">
                        <select :value="setup.x" @change="setX">
                            <option v-for="column in columns" :key="column" :value="column">{{ column }}</option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                </label>
                <div class="series-picker">
                    <span class="faint small">Values</span>
                    <button
                        v-for="name in numeric.filter((column) => column !== setup?.x)"
                        :key="name"
                        class="series-chip"
                        :class="{ on: series.includes(name) }"
                        :disabled="(series.includes(name) && series.length === 1)
                            || (! series.includes(name) && series.length >= maxSeries)"
                        @click="toggleSeries(name)"
                    >
                        <span class="swatch" :style="{ background: series.includes(name) ? colorOf(name) : '' }" />
                        {{ name }}
                    </button>
                </div>
            </div>
            <p v-if="setup.type === 'bar' && rows.length > maxBars" class="faint small note">
                Bars show the first {{ maxBars }} of {{ rows.length }} rows; use a line or aggregate the query.
            </p>
            <div v-if="series.length > 1" class="legend">
                <span v-for="name in series" :key="name">
                    <span class="swatch" :style="{ background: colorOf(name) }" />{{ name }}
                </span>
            </div>
            <div ref="wrap" class="plot" @mouseleave="hovered = null">
                <svg :width="width" :height="height" role="img" :aria-label="`${series.join(', ')} by ${setup.x}`">
                    <g class="grid">
                        <template v-for="tick in ticks" :key="tick">
                            <line
                                :x1="left"
                                :x2="left + plotWidth"
                                :y1="yOf(tick)"
                                :y2="yOf(tick)"
                                :class="{ zero: tick === 0 }"
                            />
                            <text :x="left - 8" :y="yOf(tick) + 4" text-anchor="end">
                                {{ formatTick(tick, compact) }}
                            </text>
                        </template>
                        <text
                            v-for="label in xLabels"
                            :key="label.index"
                            :x="label.x"
                            :y="height - 10"
                            text-anchor="middle"
                        >
                            {{ label.text }}
                        </text>
                    </g>
                    <line
                        v-if="hoverPoint && hovered !== null && setup.type === 'line'"
                        class="crosshair"
                        :x1="xOf(hoverPoint, hovered)"
                        :x2="xOf(hoverPoint, hovered)"
                        :y1="top"
                        :y2="top + plotHeight"
                    />
                    <rect
                        v-if="hoverPoint && hovered !== null && setup.type === 'bar'"
                        class="band"
                        :x="left + band * hovered"
                        :y="top"
                        :width="band"
                        :height="plotHeight"
                    />
                    <template v-if="setup.type === 'bar'">
                        <path v-for="bar in bars" :key="bar.key" :d="bar.path" :fill="colorOf(bar.name)" />
                    </template>
                    <template v-else>
                        <path
                            v-for="line in lines"
                            :key="line.name"
                            :d="line.path"
                            :stroke="colorOf(line.name)"
                            class="line"
                        />
                        <template v-for="(name, seriesIndex) in series" :key="name">
                            <template v-for="(point, index) in points" :key="index">
                                <circle
                                    v-if="point.values[seriesIndex] !== null && (markers || hovered === index)"
                                    :cx="xOf(point, index)"
                                    :cy="yOf(point.values[seriesIndex] as number)"
                                    r="4"
                                    :fill="colorOf(name)"
                                    class="marker"
                                />
                            </template>
                        </template>
                    </template>
                    <rect
                        class="hit"
                        :x="left"
                        :y="top"
                        :width="plotWidth"
                        :height="plotHeight"
                        @mousemove="move"
                    />
                </svg>
                <div v-if="hoverPoint" class="tooltip" :style="tooltipStyle">
                    <strong>{{ hoverPoint.label }}</strong>
                    <span v-for="(name, seriesIndex) in series" :key="name" class="tooltip-row">
                        <span class="swatch" :style="{ background: colorOf(name) }" />
                        <span class="tooltip-name">{{ name }}</span>
                        <span class="tooltip-value">
                            {{ hoverPoint.values[seriesIndex] === null ? '—'
                                : formatValue(hoverPoint.values[seriesIndex] as number) }}
                        </span>
                    </span>
                </div>
            </div>
        </template>
    </div>
</template>

<style scoped>
.result-chart {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px 10px;
}

.chart-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
}

.control,
.series-picker {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.series-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--muted);
    font-family: var(--mono);
    font-size: 12px;
    cursor: pointer;
}

.series-chip.on {
    border-color: var(--border-strong);
    color: var(--text);
}

.series-chip:disabled {
    cursor: default;
    opacity: 0.6;
}

.swatch {
    display: inline-block;
    flex-shrink: 0;
    width: 10px;
    height: 10px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
}

.legend .swatch,
.tooltip .swatch,
.series-chip.on .swatch {
    border: none;
}

.small {
    font-size: 12.5px;
}

.note {
    margin: 0;
}

.legend {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    font-size: 12.5px;
    color: var(--text-2);
}

.legend > span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.plot {
    position: relative;
    width: 100%;
}

svg {
    display: block;
    overflow: visible;
}

.grid line {
    stroke: var(--border);
    stroke-width: 1;
}

.grid line.zero {
    stroke: var(--border-strong);
}

.grid text {
    fill: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.line {
    fill: none;
    stroke-width: 2;
    stroke-linejoin: round;
    stroke-linecap: round;
}

.marker {
    stroke: var(--surface);
    stroke-width: 2;
}

.crosshair {
    stroke: var(--border-strong);
    stroke-width: 1;
}

.band {
    fill: var(--subtle);
}

.hit {
    fill: transparent;
    cursor: crosshair;
}

.tooltip {
    position: absolute;
    z-index: 2;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 150px;
    max-width: 280px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
    color: var(--text);
    font-size: 12.5px;
    pointer-events: none;
}

.tooltip strong {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tooltip-row {
    display: flex;
    align-items: center;
    gap: 6px;
}

.tooltip-name {
    flex: 1;
    overflow: hidden;
    color: var(--text-2);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tooltip-value {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
}
</style>
