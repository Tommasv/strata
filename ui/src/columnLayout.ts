import { computed, ref, watch, type Ref } from 'vue'
import { clampWidth, placeColumn } from './columnOrder.js'

type StoredLayout = {
    order: string[]
    hidden: string[]
    widths: Record<string, number>
}

const widthsOf = (value: unknown): Record<string, number> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return {}
    }

    return Object.fromEntries(Object.entries(value)
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
        .map(([column, width]) => [column, clampWidth(width)]))
}

const read = (key: string): StoredLayout => {
    try {
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as StoredLayout | null

        return {
            order: Array.isArray(parsed?.order) ? parsed.order : [],
            hidden: Array.isArray(parsed?.hidden) ? parsed.hidden : [],
            widths: widthsOf(parsed?.widths),
        }
    } catch {
        return {
            order: [],
            hidden: [],
            widths: {},
        }
    }
}

const write = (key: string, layout: StoredLayout) => {
    try {
        if (layout.order.length === 0 && layout.hidden.length === 0 && Object.keys(layout.widths).length === 0) {
            localStorage.removeItem(key)
        } else {
            localStorage.setItem(key, JSON.stringify(layout))
        }
    } catch {
        return
    }
}

export const arrange = (columns: string[], order: string[]): string[] => {
    const known = order.filter((column) => columns.includes(column))

    return [...known, ...columns.filter((column) => ! known.includes(column))]
}

export const useColumnLayout = (key: string, columns: Ref<string[]>) => {
    const stored = read(key)
    const order = ref<string[]>(stored.order)
    const hidden = ref<string[]>(stored.hidden)
    const widths = ref<Record<string, number>>(stored.widths)
    const arranged = computed(() => arrange(columns.value, order.value))
    const visible = computed(() => arranged.value.filter((column) => ! hidden.value.includes(column)))
    const customized = computed(() => hidden.value.some((column) => columns.value.includes(column))
        || arranged.value.some((column, index) => columns.value[index] !== column)
        || Object.keys(widths.value).some((column) => columns.value.includes(column)))

    const toggle = (column: string) => {
        hidden.value = hidden.value.includes(column)
            ? hidden.value.filter((item) => item !== column)
            : [...hidden.value, column]
    }

    const move = (column: string, delta: number) => {
        const next = [...arranged.value]
        const from = next.indexOf(column)
        const to = from + delta

        if (from === -1 || to < 0 || to >= next.length) {
            return
        }

        next.splice(from, 1)
        next.splice(to, 0, column)
        order.value = next
    }

    const place = (column: string, target: string, after: boolean) => {
        const next = placeColumn(arranged.value, column, target, after)

        if (next !== arranged.value) {
            order.value = next
        }
    }

    const resize = (column: string, width: number | null) => {
        const next = Object.fromEntries(Object.entries(widths.value).filter(([item]) => item !== column))

        widths.value = width === null
            ? next
            : {
                ...next,
                [column]: clampWidth(width),
            }
    }

    const reset = () => {
        order.value = []
        hidden.value = []
        widths.value = {}
    }

    watch([order, hidden, widths], () => {
        write(key, {
            order: order.value,
            hidden: hidden.value,
            widths: widths.value,
        })
    })

    return {
        arranged,
        visible,
        hidden,
        widths,
        customized,
        toggle,
        move,
        place,
        resize,
        reset,
    }
}
