import { describe, expect, it } from 'vitest'
import { emptyLayout, markOpened, normalizeLayout, renameInLayout } from '../../src/sidebar.js'
import { createStore } from '../../src/store.js'

describe('sidebar layout on the server', () => {
    it('keeps a database in one place, trims group names and keeps the opening times', () => {
        const opened = {
            shop: '2026-12-01T10:00:00.000Z',
        }

        expect(normalizeLayout({
            pinned: ['shop', 'shop'],
            groups: [
                {
                    id: 'g1',
                    name: '  Clients ',
                    databases: ['shop', 'crm'],
                },
                {
                    id: 'g2',
                    name: 'Old',
                    databases: ['crm', 'blog'],
                },
            ],
            sort: 'manual',
            order: ['shop_*', 'crm', 'crm'],
            opened: {
                fake: 'x',
            },
        }, opened)).toEqual({
            pinned: ['shop'],
            groups: [
                {
                    id: 'g1',
                    name: 'Clients',
                    databases: ['crm'],
                },
                {
                    id: 'g2',
                    name: 'Old',
                    databases: ['blog'],
                },
            ],
            sort: 'manual',
            order: ['shop_*', 'crm'],
            opened,
        })
    })

    it('refuses layouts it cannot store', () => {
        expect(() => normalizeLayout(null, {})).toThrow('Send the sidebar layout as an object')
        expect(() => normalizeLayout({
            groups: [],
            sort: 'random',
        }, {})).toThrow('Sort by one of name, size, recent')
        expect(() => normalizeLayout({
            groups: [
                {
                    id: 'g',
                    name: ' ',
                    databases: [],
                },
            ],
            sort: 'name',
        }, {})).toThrow('A group needs a name of 1 to 60 characters')
        expect(() => normalizeLayout({
            pinned: [1],
            groups: [],
            sort: 'name',
        }, {})).toThrow('Pinned databases must be a list of database names')
        expect(() => normalizeLayout({
            groups: [],
            order: 'crm',
            sort: 'manual',
        }, {})).toThrow('The order must be a list of database names')
    })

    it('remembers the last 100 opened databases, newest first', () => {
        let layout = emptyLayout()

        for (let index = 0; index < 105; index++) {
            layout = markOpened(layout, `db${index}`, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString())
        }

        expect(Object.keys(layout.opened)).toHaveLength(100)
        expect(Object.keys(layout.opened)[0]).toBe('db104')
        expect(layout.opened.db4).toBeUndefined()
    })

    it('follows renamed and deleted databases in every stored layout of the connection', () => {
        const store = createStore(':memory:')
        const layout = {
            pinned: ['shop'],
            groups: [
                {
                    id: 'g1',
                    name: 'Clients',
                    databases: ['crm', 'blog'],
                },
            ],
            sort: 'manual' as const,
            order: ['crm', 'shop', 'blog'],
            opened: {
                crm: '2026-12-01T10:00:00.000Z',
            },
        }
        store.writeSidebar('', 'local', layout)
        store.writeSidebar('alice', 'local', layout)
        store.writeSidebar('', 'other', layout)

        store.renameInSidebars('local', 'crm', 'crm_2026')
        store.renameInSidebars('local', 'shop', null)

        const renamed = {
            ...layout,
            pinned: [],
            groups: [
                {
                    ...layout.groups[0],
                    databases: ['crm_2026', 'blog'],
                },
            ],
            order: ['crm_2026', 'blog'],
            opened: {
                crm_2026: '2026-12-01T10:00:00.000Z',
            },
        }
        expect(store.readSidebar('', 'local')).toEqual(renamed)
        expect(store.readSidebar('alice', 'local')).toEqual(renamed)
        expect(store.readSidebar('', 'other')).toEqual(layout)
        expect(store.readSidebar('bob', 'local')).toEqual(emptyLayout())
        expect(renameInLayout(layout, 'blog', 'crm').groups[0].databases).toEqual(['crm'])

        store.deleteConnection('local')
        expect(store.readSidebar('alice', 'local')).toEqual(emptyLayout())
        store.close()
    })
})
