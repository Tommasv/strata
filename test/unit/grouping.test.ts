import { describe, expect, it } from 'vitest'
import { groupDatabases, groupPrefix } from '../../ui/src/grouping.js'

const database = (name: string, sizeBytes = 1) => ({
    name,
    sizeBytes,
})

describe('database grouping', () => {
    it('uses the part before the first underscore as the prefix', () => {
        expect(groupPrefix('shop_test')).toBe('shop')
        expect(groupPrefix('shop')).toBe('shop')
        expect(groupPrefix('my-app-test')).toBe('my-app-test')
        expect(groupPrefix('_private')).toBe('_private')
    })

    it('groups databases sharing a prefix and keeps single ones as they are', () => {
        const entries = groupDatabases([
            database('shop_test', 2),
            database('blog'),
            database('shop', 3),
            database('wiki'),
            database('shop_old', 5),
        ])

        expect(entries).toEqual([
            {
                kind: 'database',
                database: database('blog'),
            },
            {
                kind: 'group',
                prefix: 'shop',
                databases: [database('shop', 3), database('shop_old', 5), database('shop_test', 2)],
                sizeBytes: 10,
            },
            {
                kind: 'database',
                database: database('wiki'),
            },
        ])
    })
})
