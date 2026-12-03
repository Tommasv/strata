import { describe, expect, it } from 'vitest'
import { diagramSvg, type DiagramTable } from '../../ui/src/diagramExport.js'

const table = (name: string, x: number, columns: DiagramTable['columns']): DiagramTable => ({
    name,
    x,
    y: 0,
    width: 230,
    height: 34 + columns.length * 22 + 8,
    compact: false,
    focused: false,
    columns,
    hidden: 0,
    outgoing: 0,
    incoming: 0,
})

describe('relations diagram export', () => {
    it('draws tables, columns and arrows as plain SVG', () => {
        const svg = diagramSvg('shop · <all tables>', [
            table('orders', 0, [
                {
                    name: 'id',
                    primary: true,
                    foreign: false,
                },
                {
                    name: 'customer_id',
                    primary: false,
                    foreign: true,
                },
            ]),
            table('customers', 400, [
                {
                    name: 'id',
                    primary: true,
                    foreign: false,
                },
            ]),
        ], [
            {
                from: 'orders',
                fromColumn: 'customer_id',
                to: 'customers',
                toColumn: 'id',
                inferred: false,
            },
            {
                from: 'orders',
                fromColumn: 'customer_id',
                to: 'missing',
                toColumn: 'id',
                inferred: true,
            },
        ])

        expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="724" height="178"')).toBe(true)
        expect(svg).toContain('<title>shop · &lt;all tables&gt;</title>')
        expect(svg).not.toContain('foreignObject')
        expect(svg).toContain('>customer_id</text>')
        expect(svg).toContain('M 230 67 C 314 67, 314 45, 398 45')
        expect(svg.match(/marker-end/g)).toHaveLength(1)
    })
})
