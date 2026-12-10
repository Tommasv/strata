import { describe, expect, it } from 'vitest'
import { groupTables, type RelationLink } from '../../ui/src/relationGroups.js'

const link = (table: string, referencedTable: string): RelationLink => ({
    table,
    referencedTable,
})

describe('relation groups', () => {
    it('splits loosely connected parts of the schema and names them by their prefix or main table', () => {
        const tables = [
            'orders', 'order_items', 'invoices', 'customers', 'payments',
            'blog_posts', 'blog_comments', 'blog_tags', 'blog_post_tags',
            'settings', 'cache',
        ]
        const groups = groupTables(tables, [
            link('order_items', 'orders'),
            link('invoices', 'orders'),
            link('orders', 'customers'),
            link('payments', 'invoices'),
            link('payments', 'customers'),
            link('blog_comments', 'blog_posts'),
            link('blog_post_tags', 'blog_posts'),
            link('blog_post_tags', 'blog_tags'),
            link('blog_posts', 'customers'),
        ])

        expect(groups.map((group) => [group.label, group.tables])).toEqual([
            ['orders', ['customers', 'invoices', 'order_items', 'orders', 'payments']],
            ['blog_*', ['blog_comments', 'blog_post_tags', 'blog_posts', 'blog_tags']],
            ['Without relations', ['cache', 'settings']],
        ])
        expect(groups.at(-1)?.linked).toBe(false)
    })

    it('keeps every table in exactly one group and folds tiny groups into a neighbour', () => {
        const tables = Array.from({
            length: 120,
        }, (_, index) => `t${String(index).padStart(3, '0')}`)
        const links: RelationLink[] = []

        for (let cluster = 0; cluster < 6; cluster++) {
            const hub = tables[cluster * 20]

            for (let member = 1; member < 20; member++) {
                links.push(link(tables[cluster * 20 + member], hub))

                if (member > 1) {
                    links.push(link(tables[cluster * 20 + member], tables[cluster * 20 + member - 1]))
                }
            }

            if (cluster > 0) {
                links.push(link(hub, tables[(cluster - 1) * 20]))
            }
        }

        links.push(link('t005', 't005'), link('missing', 't001'))
        const groups = groupTables(tables, links)
        const all = groups.flatMap((group) => group.tables)

        expect(all.sort()).toEqual(tables)
        expect(groups.length).toBeGreaterThanOrEqual(4)
        expect(groups.every((group) => group.tables.length >= 3)).toBe(true)
        expect(new Set(groups.map((group) => group.label)).size).toBe(groups.length)
        expect(groups.every((group) => group.linked)).toBe(true)
    })

    it('gives the same groups whatever the order of tables and links', () => {
        const tables = ['a_1', 'a_2', 'a_3', 'b_1', 'b_2', 'b_3', 'c']
        const links = [
            link('a_2', 'a_1'), link('a_3', 'a_1'), link('b_2', 'b_1'), link('b_3', 'b_1'), link('b_1', 'a_1'),
        ]
        const first = groupTables(tables, links)
        const second = groupTables([...tables].reverse(), [...links].reverse())

        expect(second).toEqual(first)
    })
})
