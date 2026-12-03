export const minColumnWidth = 60

export const maxColumnWidth = 1200

export const placeColumn = (columns: string[], column: string, target: string, after: boolean): string[] => {
    if (column === target || ! columns.includes(column) || ! columns.includes(target)) {
        return columns
    }

    const next = columns.filter((item) => item !== column)
    const index = next.indexOf(target) + (after ? 1 : 0)

    next.splice(index, 0, column)

    return next
}

export const clampWidth = (width: number): number => Math.round(
    Math.min(maxColumnWidth, Math.max(minColumnWidth, width)),
)
