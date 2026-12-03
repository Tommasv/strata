import { randomUUID } from 'node:crypto'
import { InvalidRequestError } from './drivers/errors.js'

export const sidebarSorts = ['name', 'size', 'recent', 'manual'] as const

export type SidebarSort = typeof sidebarSorts[number]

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

const maxGroups = 100
const maxDatabases = 2000
const maxNameLength = 60
const maxOpened = 100

export const emptyLayout = (): SidebarLayout => ({
    pinned: [],
    groups: [],
    sort: 'name',
    order: [],
    opened: {},
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && ! Array.isArray(value)

const databaseNames = (value: unknown, label: string, limit = maxDatabases): string[] => {
    if (! Array.isArray(value) || value.length > limit) {
        throw new InvalidRequestError(`${label} must be a list of database names`)
    }

    const names = value.map((name) => {
        if (typeof name !== 'string' || name === '' || name.length > 257) {
            throw new InvalidRequestError(`${label} must be a list of database names`)
        }

        return name
    })

    return [...new Set(names)]
}

const groupName = (value: unknown): string => {
    const name = typeof value === 'string' ? value.trim() : ''

    if (name === '' || name.length > maxNameLength) {
        throw new InvalidRequestError(`A group needs a name of 1 to ${maxNameLength} characters`)
    }

    return name
}

export const normalizeLayout = (input: unknown, opened: Record<string, string>): SidebarLayout => {
    if (! isRecord(input)) {
        throw new InvalidRequestError('Send the sidebar layout as an object')
    }

    const sort = sidebarSorts.find((item) => item === input.sort)

    if (sort === undefined) {
        throw new InvalidRequestError(`Sort by one of ${sidebarSorts.join(', ')}`)
    }

    if (! Array.isArray(input.groups) || input.groups.length > maxGroups) {
        throw new InvalidRequestError(`Send at most ${maxGroups} groups`)
    }

    const pinned = databaseNames(input.pinned ?? [], 'Pinned databases')
    const taken = new Set(pinned)
    const ids = new Set<string>()
    const groups = input.groups.map((group: unknown): SidebarGroup => {
        if (! isRecord(group)) {
            throw new InvalidRequestError('Each group needs a name and a list of databases')
        }

        const id = typeof group.id === 'string' && /^[\w-]{1,64}$/.test(group.id) && ! ids.has(group.id)
            ? group.id
            : randomUUID()
        ids.add(id)
        const databases = databaseNames(group.databases, 'Databases of a group')
            .filter((name) => ! taken.has(name))
        databases.forEach((name) => taken.add(name))

        return {
            id,
            name: groupName(group.name),
            databases,
        }
    })

    return {
        pinned,
        groups,
        sort,
        order: databaseNames(input.order ?? [], 'The order', maxDatabases * 2),
        opened,
    }
}

export const markOpened = (layout: SidebarLayout, database: string, at: string): SidebarLayout => ({
    ...layout,
    opened: Object.fromEntries(Object.entries({
        ...layout.opened,
        [database]: at,
    }).sort(([, a], [, b]) => b.localeCompare(a)).slice(0, maxOpened)),
})

const replaceName = (names: string[], from: string, to: string | null): string[] => {
    const replaced = names.flatMap((name) => {
        if (name !== from) {
            return [name]
        }

        return to === null ? [] : [to]
    })

    return [...new Set(replaced)]
}

export const renameInLayout = (layout: SidebarLayout, from: string, to: string | null): SidebarLayout => {
    const opened = Object.fromEntries(Object.entries(layout.opened).flatMap(([name, at]) => {
        if (name !== from) {
            return [[name, at]]
        }

        return to === null ? [] : [[to, at]]
    }))

    return {
        ...layout,
        pinned: replaceName(layout.pinned, from, to),
        groups: layout.groups.map((group) => ({
            ...group,
            databases: replaceName(group.databases, from, to),
        })),
        order: replaceName(layout.order, from, to),
        opened,
    }
}
