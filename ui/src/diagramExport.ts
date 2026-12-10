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

export type DiagramGroup = {
    id: string
    label: string
    count: number
    x: number
    y: number
    width: number
    height: number
}

export type DiagramGroupLink = {
    from: string
    to: string
    count: number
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
    group: '#f6f6f8',
    groupLink: '#a1a1aa',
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

const groupShape = (group: DiagramGroup): string => [
    `<rect x="${group.x}" y="${group.y}" width="${group.width}" height="${group.height}" rx="14" `
        + `fill="${palette.group}" stroke="${palette.divider}"/>`,
    `<text x="${group.x + 16}" y="${group.y + 32}" font-family="${escape(sans)}" font-size="20" `
        + `font-weight="700" fill="${palette.text}">${escape(clip(group.label, 32))}</text>`,
    `<text x="${group.x + 16}" y="${group.y + 52}" font-family="${escape(sans)}" font-size="13" `
        + `fill="${palette.inferred}">${group.count} ${group.count === 1 ? 'table' : 'tables'}</text>`,
].join('')

const groupLinkShape = (link: DiagramGroupLink, groups: Map<string, DiagramGroup>): string => {
    const from = groups.get(link.from)
    const to = groups.get(link.to)

    if (from === undefined || to === undefined) {
        return ''
    }

    const center = (group: DiagramGroup) => [group.x + group.width / 2, group.y + group.height / 2]
    const [fromX, fromY] = center(from)
    const [toX, toY] = center(to)
    const vertical = Math.abs(toY - fromY) > Math.abs(toX - fromX) * 1.5
    const start = vertical
        ? [fromX, toY > fromY ? from.y + from.height : from.y]
        : [toX > fromX ? from.x + from.width : from.x, fromY]
    const end = vertical
        ? [toX, toY > fromY ? to.y : to.y + to.height]
        : [toX > fromX ? to.x : to.x + to.width, toY]
    const bend = Math.max(40, vertical ? Math.abs(end[1] - start[1]) / 2 : Math.abs(end[0] - start[0]) / 2)
    const control = vertical
        ? `${start[0]} ${start[1] + Math.sign(end[1] - start[1]) * bend}, `
            + `${end[0]} ${end[1] - Math.sign(end[1] - start[1]) * bend}`
        : `${start[0] + Math.sign(end[0] - start[0]) * bend} ${start[1]}, `
            + `${end[0] - Math.sign(end[0] - start[0]) * bend} ${end[1]}`
    const middleX = (start[0] + end[0]) / 2
    const middleY = (start[1] + end[1]) / 2
    const label = String(link.count)
    const labelWidth = 12 + label.length * 7

    return `<path d="M ${start[0]} ${start[1]} C ${control}, ${end[0]} ${end[1]}" fill="none" `
        + `stroke="${palette.groupLink}" stroke-width="${Math.min(1.5 + Math.log2(link.count), 5)}"/>`
        + `<rect x="${middleX - labelWidth / 2}" y="${middleY - 9}" width="${labelWidth}" height="18" rx="9" `
        + `fill="${palette.surface}" stroke="${palette.divider}"/>`
        + `<text x="${middleX}" y="${middleY + 4}" text-anchor="middle" font-family="${escape(sans)}" `
        + `font-size="11" font-weight="600" fill="${palette.text2}">${label}</text>`
}

export const diagramSvg = (
    title: string,
    tables: DiagramTable[],
    edges: DiagramEdge[],
    groups: DiagramGroup[] = [],
    groupLinks: DiagramGroupLink[] = [],
): string => {
    const byName = new Map(tables.map((table) => [table.name, table]))
    const groupById = new Map(groups.map((group) => [group.id, group]))
    const boxes = [...tables, ...groups]
    const left = Math.min(...boxes.map((box) => box.x)) - margin
    const top = Math.min(...boxes.map((box) => box.y)) - margin - 28
    const right = Math.max(...boxes.map((box) => box.x + box.width)) + margin + 30
    const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + margin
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
        ...groups.map(groupShape),
        ...groupLinks.map((link) => groupLinkShape(link, groupById)),
        ...lines,
        ...tables.map(tableShape),
        '</svg>',
    ].join('\n')
}
