import { describe, expect, it } from 'vitest'
import {
    addGroup,
    buildSidebar,
    deleteGroup,
    emptyLayout,
    manualLayout,
    moveGroup,
    moveToEnd,
    moveToGroup,
    pin,
    pinAt,
    placeInGroup,
    placeInList,
    prefixKey,
    removeFromGroups,
    shiftGroup,
    unpin,
    type SidebarLayout,
} from '../../ui/src/sidebarLayout.js'

const database = (name: string, sizeBytes = 1) => ({
    name,
    sizeBytes,
})

const databases = [
    database('blog', 5),
    database('shop', 30),
    database('shop_test', 2),
    database('wiki', 10),
    database('crm', 20),
]

const layout = (changes: Partial<SidebarLayout> = {}): SidebarLayout => ({
    ...emptyLayout(),
    ...changes,
})

const names = (items: Array<{
    name: string
}>) => items.map((item) => item.name)

describe('sidebar layout', () => {
    it('shows pinned databases first, then own groups and the rest grouped by prefix', () => {
        const view = buildSidebar(databases, layout({
            pinned: ['wiki', 'gone'],
            groups: [
                {
                    id: 'g1',
                    name: 'Clients',
                    databases: ['crm', 'blog', 'wiki'],
                },
            ],
        }))

        expect(names(view.pinned)).toEqual(['wiki'])
        expect(view.groups.map((custom) => [custom.group.name, names(custom.databases), custom.sizeBytes]))
            .toEqual([['Clients', ['blog', 'crm'], 25]])
        expect(view.rest.map((entry) => entry.kind === 'group' ? entry.prefix : entry.database.name))
            .toEqual(['shop'])
    })

    it('sorts the rest and group members by size or by the last opening', () => {
        const bySize = buildSidebar(databases, layout({
            sort: 'size',
        }))

        expect(bySize.rest.map((entry) => entry.kind === 'group' ? entry.prefix : entry.database.name))
            .toEqual(['shop', 'crm', 'wiki', 'blog'])

        const recent = buildSidebar(databases, layout({
            sort: 'recent',
            opened: {
                blog: '2026-12-01T10:00:00.000Z',
                shop_test: '2026-12-02T10:00:00.000Z',
            },
            groups: [
                {
                    id: 'g1',
                    name: 'Mine',
                    databases: ['crm', 'wiki', 'blog'],
                },
            ],
        }))

        expect(names(recent.groups[0].databases)).toEqual(['blog', 'crm', 'wiki'])
        expect(recent.rest).toEqual([
            {
                kind: 'group',
                prefix: 'shop',
                databases: [database('shop_test', 2), database('shop', 30)],
                sizeBytes: 32,
            },
        ])
    })

    it('pins, reorders and unpins without keeping a database in two places', () => {
        let current = addGroup(layout(), {
            id: 'g1',
            name: 'Clients',
            databases: ['crm'],
        })
        current = pin(current, 'crm')
        current = pin(current, 'blog')
        current = pinAt(current, 'wiki', 'crm', false)

        expect(current.pinned).toEqual(['wiki', 'crm', 'blog'])
        expect(current.groups[0].databases).toEqual([])

        current = pinAt(current, 'wiki', 'blog', true)
        expect(current.pinned).toEqual(['crm', 'blog', 'wiki'])
        expect(pinAt(current, 'blog', 'blog', true)).toBe(current)

        current = unpin(current, 'wiki')
        expect(current.pinned).toEqual(['crm', 'blog'])
    })

    it('keeps the shown order when switching to a custom order and then moves databases anywhere', () => {
        const start = layout({
            sort: 'size',
            groups: [
                {
                    id: 'g1',
                    name: 'Mine',
                    databases: ['blog', 'crm'],
                },
            ],
        })
        const manual = manualLayout(start, buildSidebar(databases, start))
        const keys = (view: ReturnType<typeof buildSidebar<typeof databases[number]>>) => view.rest
            .map((entry) => entry.kind === 'group' ? prefixKey(entry.prefix) : entry.database.name)

        expect(manual.sort).toBe('manual')
        expect(manual.order).toEqual(['shop_*', 'shop', 'shop_test', 'wiki'])
        expect(manual.groups[0].databases).toEqual(['crm', 'blog'])
        expect(keys(buildSidebar(databases, manual))).toEqual(['shop_*', 'wiki'])
        expect(manualLayout(manual, buildSidebar(databases, manual))).toBe(manual)

        const moved = placeInList(manual, 'wiki', 'shop_*', false)
        expect(keys(buildSidebar(databases, moved))).toEqual(['wiki', 'shop_*'])

        const members = placeInList(moved, 'shop_test', 'shop', false)
        const prefixed = buildSidebar(databases, members).rest[1]
        expect(prefixed.kind === 'group' && prefixed.databases.map((item) => item.name)).toEqual(['shop_test', 'shop'])

        const grouped = placeInGroup(members, 'wiki', 'g1', 'crm', true)
        expect(grouped.groups[0].databases).toEqual(['crm', 'wiki', 'blog'])
        expect(names(buildSidebar(databases, grouped).groups[0].databases)).toEqual(['crm', 'wiki', 'blog'])

        const pinned = pin(grouped, 'blog')
        const last = moveToEnd(pinned, 'blog')
        expect(last.pinned).toEqual([])
        expect(last.order.at(-1)).toBe('blog')
        expect(keys(buildSidebar(databases, last))).toEqual(['shop_*', 'blog'])
    })

    it('moves databases between groups and back to the list', () => {
        let current = addGroup(addGroup(layout({
            pinned: ['blog'],
        }), {
            id: 'a',
            name: 'A',
            databases: [],
        }), {
            id: 'b',
            name: 'B',
            databases: ['wiki'],
        })
        current = moveToGroup(current, 'blog', 'a')
        current = moveToGroup(current, 'wiki', 'a')

        expect(current.pinned).toEqual([])
        expect(current.groups.map((group) => group.databases)).toEqual([['blog', 'wiki'], []])

        current = removeFromGroups(current, 'blog')
        expect(current.groups[0].databases).toEqual(['wiki'])

        current = deleteGroup(current, 'a')
        expect(current.groups.map((group) => group.id)).toEqual(['b'])
    })

    it('reorders groups by dragging and by moving them up and down', () => {
        const current = layout({
            groups: ['a', 'b', 'c'].map((id) => ({
                id,
                name: id,
                databases: [],
            })),
        })

        expect(moveGroup(current, 'c', 'a', false).groups.map((group) => group.id)).toEqual(['c', 'a', 'b'])
        expect(moveGroup(current, 'a', 'c', false).groups.map((group) => group.id)).toEqual(['b', 'a', 'c'])
        expect(moveGroup(current, 'a', 'c', true).groups.map((group) => group.id)).toEqual(['b', 'c', 'a'])
        expect(shiftGroup(current, 'b', 1).groups.map((group) => group.id)).toEqual(['a', 'c', 'b'])
        expect(shiftGroup(current, 'a', -1)).toEqual(current)
    })
})
