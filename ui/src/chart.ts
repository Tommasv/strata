type CellValue = string | number | boolean | null | {
    binary: true
    length: number
    hex: string
}

export type ChartRow = Record<string, CellValue>

export type AxisKind = 'time' | 'number' | 'category'

export type ChartType = 'bar' | 'line'

export type ChartSetup = {
    type: ChartType
    x: string
    series: string[]
}

export const maxSeries = 8

export const maxBars = 60

const datePattern = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/

export const numberOf = (value: CellValue): number | null => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null
    }

    if (typeof value === 'string' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value.trim())) {
        return Number(value)
    }

    return null
}

const present = (rows: ChartRow[], column: string): CellValue[] => rows.map((row) => row[column])
    .filter((value) => value !== null && value !== undefined)

export const numericColumns = (columns: string[], rows: ChartRow[]): string[] => columns.filter((column) => {
    const values = present(rows, column)

    return values.length > 0 && values.every((value) => numberOf(value) !== null)
})

export const axisKind = (column: string, rows: ChartRow[]): AxisKind => {
    const values = present(rows, column)

    if (values.length > 0 && values.every((value) => typeof value === 'string' && datePattern.test(value))) {
        return 'time'
    }

    if (values.length > 0 && values.every((value) => numberOf(value) !== null)) {
        return 'number'
    }

    return 'category'
}

const looksLikeKey = (column: string): boolean => /(^id$|_id$|^year$|^month$|^day$)/i.test(column)

export const defaultSetup = (columns: string[], rows: ChartRow[]): ChartSetup | null => {
    const numeric = numericColumns(columns, rows)
    const x = columns.find((column) => ! numeric.includes(column))
        ?? columns.find((column) => looksLikeKey(column))
        ?? columns[0]
    const series = numeric.filter((column) => column !== x && ! looksLikeKey(column)).slice(0, 1)

    if (x === undefined || series.length === 0) {
        return null
    }

    return {
        type: axisKind(x, rows) === 'category' ? 'bar' : 'line',
        x,
        series,
    }
}

const niceStep = (span: number, count: number): number => {
    const raw = span / Math.max(count, 1)
    const power = 10 ** Math.floor(Math.log10(raw))
    const fraction = raw / power
    const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10

    return nice * power
}

export const niceTicks = (low: number, high: number, count = 5): number[] => {
    const min = Math.min(low, 0)
    const max = Math.max(high, 0)

    if (min === max) {
        return [0, max === 0 ? 1 : max]
    }

    const step = niceStep(max - min, count)
    const ticks: number[] = []

    for (let value = Math.floor(min / step) * step; value <= Math.ceil(max / step) * step + step / 2; value += step) {
        ticks.push(Math.round(value / step) * step)
    }

    return ticks.map((value) => Number(value.toPrecision(12)))
}

export const formatTick = (value: number, compact: boolean): string => {
    if (! compact) {
        return value.toLocaleString('en', {
            maximumFractionDigits: 2,
        })
    }

    const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]
    const unit = units.find(([size]) => Math.abs(value) >= size)

    return unit === undefined
        ? value.toLocaleString('en')
        : `${Number((value / unit[0]).toFixed(1)).toLocaleString('en')}${unit[1]}`
}

export const formatValue = (value: number): string => value.toLocaleString('en', {
    maximumFractionDigits: 2,
})

export const xValue = (value: CellValue, kind: AxisKind): number | null => {
    if (kind === 'time') {
        const time = typeof value === 'string' ? Date.parse(value.replace(' ', 'T')) : Number.NaN

        return Number.isNaN(time) ? null : time
    }

    return numberOf(value)
}

export const timeLabels = (values: string[]): string[] => {
    const days = new Set(values.map((value) => value.slice(0, 10)))

    return values.map((value) => days.size === 1 && value.length > 10 ? value.slice(11, 16) : value.slice(0, 10))
}
