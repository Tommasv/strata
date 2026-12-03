import { groupDatabases, type Named, type SidebarEntry } from './grouping.js'

export type SidebarSort = 'name' | 'size' | 'recent' | 'manual'

export type SidebarGroup = {
    id: string
    name: string
    databases: string[]
}

export type SidebarLayout = {
    pinned: string[]
    groups: SidebarGroup[]
    sort: SidebarSort
    order: string[]
    opened: Record<string, string>
}

export type CustomGroup<T extends Named> = {
    group: SidebarGroup
    databases: T[]
    sizeBytes: number
}

export type SidebarView<T extends Named> = {
    pinned: T[]
    groups: Array<CustomGroup<T>>
    rest: Array<SidebarEntry<T>>
}

export const emptyLayout = (): SidebarLayout => ({
    pinned: [],
    groups: [],
    sort: 'name',
    order: [],
    opened: {},
})

const byName = (a: string, b: string): number => a.localeCompare(b)

const entryName = <T extends Named>(entry: SidebarEntry<T>): string => entry.kind === 'group'
    ? entry.prefix
    : entry.database.name

export const prefixKey = (prefix: string): string => `${prefix}_*`

export const orderKey = <T extends Named>(entry: SidebarEntry<T>): string => entry.kind === 'group'
    ? prefixKey(entry.prefix)
    : entry.database.name

const entrySize = <T extends Named>(entry: SidebarEntry<T>): number => entry.kind === 'group'
    ? entry.sizeBytes
    : entry.database.sizeBytes

const entryOpened = <T extends Named>(entry: SidebarEntry<T>, opened: Record<string, string>): string =>
    entry.kind === 'group'
        ? entry.databases.map((member) => opened[member.name] ?? '').sort().at(-1) ?? ''
        : opened[entry.database.name] ?? ''

export const compareDatabases = <T extends Named>(sort: SidebarSort, opened: Record<string, string>) =>
    (a: T, b: T): number => {
        if (sort === 'size' && a.sizeBytes !== b.sizeBytes) {
            return b.sizeBytes - a.sizeBytes
        }

        if (sort === 'recent') {
            const difference = (opened[b.name] ?? '').localeCompare(opened[a.name] ?? '')

            if (difference !== 0) {
                return difference
            }
        }

        return byName(a.name, b.name)
    }

const compareEntries = <T extends Named>(sort: SidebarSort, opened: Record<string, string>) =>
    (a: SidebarEntry<T>, b: SidebarEntry<T>): number => {
        if (sort === 'size' && entrySize(a) !== entrySize(b)) {
            return entrySize(b) - entrySize(a)
        }

        if (sort === 'recent') {
            const difference = entryOpened(b, opened).localeCompare(entryOpened(a, opened))

            if (difference !== 0) {
                return difference
            }
        }

        return byName(entryName(a), entryName(b))
    }

export const buildSidebar = <T extends Named>(databases: T[], layout: SidebarLayout): SidebarView<T> => {
    const byNameMap = new Map(databases.map((database) => [database.name, database]))
    const placed = new Set<string>()
    const manual = layout.sort === 'manual'
    const rank = new Map(layout.order.map((key, index) => [key, index]))
    const byOrder = (a: string, b: string): number =>
        (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || byName(a, b)
    const compare = manual
        ? (a: T, b: T): number => byOrder(a.name, b.name)
        : compareDatabases<T>(layout.sort, layout.opened)
    const pinned = layout.pinned.flatMap((name) => {
        const database = byNameMap.get(name)

        if (database === undefined || placed.has(name)) {
            return []
        }

        placed.add(name)

        return [database]
    })
    const groups = layout.groups.map((group): CustomGroup<T> => {
        const members = group.databases.flatMap((name) => {
            const database = byNameMap.get(name)

            if (database === undefined || placed.has(name)) {
                return []
            }

            placed.add(name)

            return [database]
        })

        if (! manual) {
            members.sort(compare)
        }

        return {
            group,
            databases: members,
            sizeBytes: members.reduce((sum, member) => sum + member.sizeBytes, 0),
        }
    })
    const rest = groupDatabases(databases.filter((database) => ! placed.has(database.name)))
        .map((entry) => entry.kind === 'group'
            ? {
                ...entry,
                databases: [...entry.databases].sort(compare),
            }
            : entry)
        .sort(manual
            ? (a, b) => byOrder(orderKey(a), orderKey(b))
            : compareEntries<T>(layout.sort, layout.opened))

    return {
        pinned,
        groups,
        rest,
    }
}

const without = (layout: SidebarLayout, name: string): SidebarLayout => ({
    ...layout,
    pinned: layout.pinned.filter((item) => item !== name),
    groups: layout.groups.map((group) => ({
        ...group,
        databases: group.databases.filter((item) => item !== name),
    })),
})

export const moveKey = (keys: string[], key: string, target: string, after: boolean): string[] => {
    if (key === target) {
        return keys
    }

    const rest = keys.filter((item) => item !== key)
    const base = rest.includes(target) ? rest : [...rest, target]
    const index = base.indexOf(target) + (after ? 1 : 0)

    return [...base.slice(0, index), key, ...base.slice(index)]
}

export const pin = (layout: SidebarLayout, name: string): SidebarLayout => {
    const cleared = without(layout, name)

    return {
        ...cleared,
        pinned: [...cleared.pinned, name],
    }
}

export const unpin = (layout: SidebarLayout, name: string): SidebarLayout => ({
    ...layout,
    pinned: layout.pinned.filter((item) => item !== name),
})

export const moveToGroup = (layout: SidebarLayout, name: string, groupId: string): SidebarLayout => {
    const cleared = without(layout, name)

    return {
        ...cleared,
        groups: cleared.groups.map((group) => group.id === groupId
            ? {
                ...group,
                databases: [...group.databases, name],
            }
            : group),
    }
}

export const removeFromGroups = (layout: SidebarLayout, name: string): SidebarLayout => ({
    ...without(layout, name),
    pinned: layout.pinned,
})

export const addGroup = (layout: SidebarLayout, group: SidebarGroup): SidebarLayout => {
    const cleared = group.databases.reduce(without, layout)

    return {
        ...cleared,
        groups: [...cleared.groups, group],
    }
}

export const renameGroup = (layout: SidebarLayout, id: string, name: string): SidebarLayout => ({
    ...layout,
    groups: layout.groups.map((group) => group.id === id
        ? {
            ...group,
            name,
        }
        : group),
})

export const deleteGroup = (layout: SidebarLayout, id: string): SidebarLayout => ({
    ...layout,
    groups: layout.groups.filter((group) => group.id !== id),
})

export const moveGroup = (layout: SidebarLayout, id: string, target: string, after: boolean): SidebarLayout => {
    const ids = moveKey(layout.groups.map((group) => group.id), id, target, after)

    return {
        ...layout,
        groups: ids.flatMap((groupId) => layout.groups.filter((group) => group.id === groupId)),
    }
}

const shifted = <T>(items: T[], index: number, delta: number): T[] => {
    const target = index + delta

    if (index === -1 || target < 0 || target >= items.length) {
        return items
    }

    const next = [...items]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)

    return next
}

export const shiftGroup = (layout: SidebarLayout, id: string, delta: number): SidebarLayout => ({
    ...layout,
    groups: shifted(layout.groups, layout.groups.findIndex((group) => group.id === id), delta),
})

export const groupOf = (layout: SidebarLayout, name: string): SidebarGroup | null =>
    layout.groups.find((group) => group.databases.includes(name)) ?? null

export const manualLayout = <T extends Named>(layout: SidebarLayout, view: SidebarView<T>): SidebarLayout => {
    if (layout.sort === 'manual') {
        return layout
    }

    const visible = view.rest.flatMap((entry) => entry.kind === 'group'
        ? [prefixKey(entry.prefix), ...entry.databases.map((member) => member.name)]
        : [entry.database.name])

    return {
        ...layout,
        sort: 'manual',
        order: [...visible, ...layout.order.filter((key) => ! visible.includes(key))],
        groups: layout.groups.map((group) => {
            const shown = view.groups.find((custom) => custom.group.id === group.id)?.databases
                .map((member) => member.name) ?? []

            return {
                ...group,
                databases: [...shown, ...group.databases.filter((name) => ! shown.includes(name))],
            }
        }),
    }
}

export const pinAt = (layout: SidebarLayout, name: string, target: string, after: boolean): SidebarLayout => {
    if (name === target) {
        return layout
    }

    const cleared = without(layout, name)

    return {
        ...cleared,
        pinned: moveKey(cleared.pinned, name, target, after),
    }
}

export const placeInGroup = (
    layout: SidebarLayout,
    name: string,
    groupId: string,
    target: string,
    after: boolean,
): SidebarLayout => {
    if (name === target) {
        return layout
    }

    const cleared = without(layout, name)

    return {
        ...cleared,
        groups: cleared.groups.map((group) => group.id === groupId
            ? {
                ...group,
                databases: moveKey(group.databases, name, target, after),
            }
            : group),
    }
}

export const placeInList = (layout: SidebarLayout, key: string, target: string, after: boolean): SidebarLayout => {
    if (key === target) {
        return layout
    }

    const cleared = without(layout, key)

    return {
        ...cleared,
        order: moveKey(cleared.order, key, target, after),
    }
}

export const moveToEnd = (layout: SidebarLayout, key: string): SidebarLayout => {
    const cleared = without(layout, key)

    return {
        ...cleared,
        order: [...cleared.order.filter((item) => item !== key), key],
    }
}
