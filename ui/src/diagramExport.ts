export type DiagramColumn = {
    name: string
    primary: boolean
    foreign: boolean
}

export type DiagramTable = {
    name: string
    x: number
    y: number
    width: number
    height: number
    compact: boolean
    focused: boolean
    columns: DiagramColumn[]
    hidden: number
    outgoing: number
    incoming: number
}

export type DiagramEdge = {
    from: string
    fromColumn: string
    to: string
    toColumn: string
    inferred: boolean
}

const palette = {
    background: '#ffffff',
    surface: '#ffffff',
    header: '#fafafa',
    focusHeader: '#ededfc',
    border: '#d4d4da',
    divider: '#e6e6ea',
    text: '#18181b',
    text2: '#3f3f46',
    faint: '#a1a1aa',
    accent: '#5b5bd6',
    accentText: '#4747c2',
    key: '#d97706',
    inferred: '#71717a',
}

const sans = 'Inter, -apple-system, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif'

const mono = 'ui-monospace, \'SF Mono\', \'JetBrains Mono\', Menlo, Consolas, monospace'

const margin = 32

const headerHeight = 34

const rowHeight = 22

const escape = (value: string): string => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const clip = (value: string, limit: number): string => value.length > limit ? `${value.slice(0, limit - 1)}…` : value

const anchorY = (table: DiagramTable, column: string): number => {
    if (table.compact) {
        return table.y + table.height / 2
    }

    const index = table.columns.findIndex((item) => item.name === column)

    return index === -1 ? table.y + headerHeight / 2 : table.y + headerHeight + index * rowHeight + rowHeight / 2
}

const edgePath = (edge: DiagramEdge, tables: Map<string, DiagramTable>): string | null => {
    const from = tables.get(edge.from)
    const to = tables.get(edge.to)

    if (from === undefined || to === undefined) {
        return null
    }

    const startX = from.x + from.width
    const startY = anchorY(from, edge.fromColumn)
    const endY = anchorY(to, edge.toColumn)

    if (from === to) {
        const loop = 28

        return `M ${startX} ${startY} C ${startX + loop} ${startY}, ${startX + loop} ${endY - 14}, `
            + `${startX + 2} ${endY - 4}`
    }

    const endX = to.x - 2
    const bend = Math.max(40, Math.abs(endX - startX) / 2)

    return `M ${startX} ${startY} C ${startX + bend} ${startY}, ${endX - bend} ${endY}, ${endX} ${endY}`
}

const columnRow = (table: DiagramTable, column: DiagramColumn, index: number): string => {
    const top = table.y + headerHeight + index * rowHeight
    const middle = top + rowHeight / 2
    const marker = column.primary
        ? `<circle cx="${table.x + 18}" cy="${middle}" r="3.5" fill="${palette.key}"/>`
        : column.foreign
            ? `<circle cx="${table.x + 18}" cy="${middle}" r="3" fill="none" stroke="${palette.accent}" `
                + 'stroke-width="1.5"/>'
            : ''
    const color = column.primary ? palette.text : column.foreign ? palette.accentText : palette.text2

    return `${marker}<text x="${table.x + 31}" y="${middle + 4}" font-family="${escape(mono)}" font-size="12" `
        + `font-weight="${column.primary ? 600 : 400}" fill="${color}">${escape(clip(column.name, 26))}</text>`
}

const tableShape = (table: DiagramTable): string => {
    const parts = [
        '<g>',
        `<rect x="${table.x}" y="${table.y}" width="${table.width}" height="${table.height}" rx="10" `
            + `fill="${palette.surface}" stroke="${table.focused ? palette.accent : palette.border}" `
            + `stroke-width="${table.focused ? 2 : 1}"/>`,
    ]

    if (table.compact) {
        parts.push(
            `<text x="${table.x + 12}" y="${table.y + 19}" font-family="${escape(sans)}" font-size="12.5" `
                + `font-weight="650" fill="${palette.text}">${escape(clip(table.name, 28))}</text>`,
            `<text x="${table.x + 12}" y="${table.y + 40}" font-family="${escape(sans)}" font-size="11.5" `
                + `fill="${palette.faint}">→ ${table.outgoing}   ← ${table.incoming}   ${table.hidden} columns</text>`,
        )
    } else {
        parts.push(
            `<path d="M ${table.x + 0.5} ${table.y + headerHeight} V ${table.y + 10} `
                + `Q ${table.x + 0.5} ${table.y + 0.5} ${table.x + 10} ${table.y + 0.5} `
                + `H ${table.x + table.width - 10} `
                + `Q ${table.x + table.width - 0.5} ${table.y + 0.5} ${table.x + table.width - 0.5} ${table.y + 10} `
                + `V ${table.y + headerHeight} Z" fill="${table.focused ? palette.focusHeader : palette.header}"/>`,
            `<line x1="${table.x}" y1="${table.y + headerHeight}" x2="${table.x + table.width}" `
                + `y2="${table.y + headerHeight}" stroke="${palette.divider}"/>`,
            `<text x="${table.x + 12}" y="${table.y + 21}" font-family="${escape(sans)}" font-size="12.5" `
                + `font-weight="650" fill="${palette.text}">${escape(clip(table.name, 28))}</text>`,
            ...table.columns.map((column, index) => columnRow(table, column, index)),
        )

        if (table.hidden > 0) {
            const top = table.y + headerHeight + table.columns.length * rowHeight
            parts.push(`<text x="${table.x + 12}" y="${top + 14}" `
                + `font-family="${escape(sans)}" font-size="11.5" fill="${palette.faint}">+${table.hidden} more `
                + 'columns</text>')
        }
    }

    parts.push('</g>')

    return parts.join('')
}

export const diagramSvg = (title: string, tables: DiagramTable[], edges: DiagramEdge[]): string => {
    const byName = new Map(tables.map((table) => [table.name, table]))
    const left = Math.min(...tables.map((table) => table.x)) - margin
    const top = Math.min(...tables.map((table) => table.y)) - margin - 28
    const right = Math.max(...tables.map((table) => table.x + table.width)) + margin + 30
    const bottom = Math.max(...tables.map((table) => table.y + table.height)) + margin
    const width = Math.ceil(right - left)
    const height = Math.ceil(bottom - top)
    const lines = edges.map((edge) => {
        const path = edgePath(edge, byName)
        const color = edge.inferred ? palette.inferred : palette.accent

        return path === null
            ? ''
            : `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"${edge.inferred
                ? ' stroke-dasharray="6 5"'
                : ''} marker-end="url(#${edge.inferred ? 'arrow-inferred' : 'arrow'})"/>`
    })
    const marker = (id: string, color: string) => `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" `
        + 'markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">'
        + `<path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/></marker>`

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" `
            + `viewBox="${left} ${top} ${width} ${height}">`,
        `<title>${escape(title)}</title>`,
        `<defs>${marker('arrow', palette.accent)}${marker('arrow-inferred', palette.inferred)}</defs>`,
        `<rect x="${left}" y="${top}" width="${width}" height="${height}" fill="${palette.background}"/>`,
        `<text x="${left + margin}" y="${top + margin}" font-family="${escape(sans)}" font-size="14" `
            + `font-weight="650" fill="${palette.text}">${escape(title)}</text>`,
        ...lines,
        ...tables.map(tableShape),
        '</svg>',
    ].join('\n')
}
