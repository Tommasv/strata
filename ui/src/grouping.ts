export type Named = {
    name: string
    sizeBytes: number
}

export type SidebarEntry<T extends Named> =
    | {
        kind: 'database'
        database: T
    }
    | {
        kind: 'group'
        prefix: string
        databases: T[]
        sizeBytes: number
    }

export const groupPrefix = (name: string): string => {
    const separator = name.indexOf('_')

    return separator > 0 ? name.slice(0, separator) : name
}

export const groupDatabases = <T extends Named>(databases: T[]): Array<SidebarEntry<T>> => {
    const byPrefix = new Map<string, T[]>()

    for (const database of databases) {
        const prefix = groupPrefix(database.name)
        byPrefix.set(prefix, [...byPrefix.get(prefix) ?? [], database])
    }

    return [...byPrefix.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([prefix, members]): Array<SidebarEntry<T>> => members.length === 1
            ? [
                {
                    kind: 'database',
                    database: members[0],
                },
            ]
            : [
                {
                    kind: 'group',
                    prefix,
                    databases: [...members].sort((a, b) => a.name.localeCompare(b.name)),
                    sizeBytes: members.reduce((sum, member) => sum + member.sizeBytes, 0),
                },
            ])
}
