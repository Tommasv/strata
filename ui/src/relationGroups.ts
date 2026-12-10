export type RelationLink = {
    table: string
    referencedTable: string
}

export type RelationGroup = {
    id: string
    label: string
    tables: string[]
    linked: boolean
}

const smallest = 3

const prefixOf = (name: string): string | null => {
    const match = /^([a-z0-9]+)[_.]/i.exec(name)

    return match === null ? null : match[1].toLowerCase()
}

const neighbours = (tables: string[], links: RelationLink[]): Map<string, Map<string, number>> => {
    const known = new Set(tables)
    const weights = new Map(tables.map((table) => [table, new Map<string, number>()]))

    for (const link of links) {
        if (link.table === link.referencedTable || ! known.has(link.table) || ! known.has(link.referencedTable)) {
            continue
        }

        const prefix = prefixOf(link.table)
        const weight = prefix !== null && prefix === prefixOf(link.referencedTable) ? 2 : 1

        for (const [from, to] of [[link.table, link.referencedTable], [link.referencedTable, link.table]]) {
            const around = weights.get(from) as Map<string, number>
            around.set(to, (around.get(to) ?? 0) + weight)
        }
    }

    return weights
}

const sum = (values: Iterable<number>): number => {
    let total = 0

    for (const value of values) {
        total += value
    }

    return total
}

type Unit = {
    size: number
    inner: number
    links: Map<string, number>
}

const moveUnits = (units: Map<string, Unit>, cap: number, twiceTotal: number): Map<string, string> => {
    const degree = new Map([...units.entries()].map(([id, unit]) => [id, sum(unit.links.values()) + unit.inner * 2]))
    const order = [...units.keys()].sort((a, b) => (degree.get(b) as number) - (degree.get(a) as number)
        || a.localeCompare(b))
    const community = new Map(order.map((id) => [id, id]))
    const totals = new Map(order.map((id) => [id, degree.get(id) as number]))
    const sizes = new Map(order.map((id) => [id, (units.get(id) as Unit).size]))

    for (let pass = 0; pass < 30; pass++) {
        let moved = false

        for (const id of order) {
            const unit = units.get(id) as Unit
            const own = community.get(id) as string
            const unitDegree = degree.get(id) as number
            totals.set(own, (totals.get(own) as number) - unitDegree)
            sizes.set(own, (sizes.get(own) as number) - unit.size)
            const links = new Map<string, number>()

            for (const [other, weight] of unit.links) {
                const target = community.get(other) as string
                links.set(target, (links.get(target) ?? 0) + weight)
            }

            const gain = (target: string) => (links.get(target) ?? 0)
                - (totals.get(target) ?? 0) * unitDegree / twiceTotal
            let best = own
            let bestGain = gain(own)

            for (const target of [...links.keys()].sort()) {
                const value = gain(target)

                if (target !== own && (sizes.get(target) ?? 0) + unit.size <= cap && value > bestGain + 1e-9) {
                    best = target
                    bestGain = value
                }
            }

            community.set(id, best)
            totals.set(best, (totals.get(best) ?? 0) + unitDegree)
            sizes.set(best, (sizes.get(best) ?? 0) + unit.size)
            moved ||= best !== own
        }

        if (! moved) {
            break
        }
    }

    return community
}

const communities = (nodes: string[], weights: Map<string, Map<string, number>>): Map<string, string> => {
    const cap = Math.max(8, Math.round(Math.sqrt(nodes.length) * 2))
    const twiceTotal = sum(nodes.map((node) => sum((weights.get(node) as Map<string, number>).values())))
    let units = new Map(nodes.map((node) => [
        node,
        {
            size: 1,
            inner: 0,
            links: new Map(weights.get(node)),
        },
    ]))
    const membership = new Map(nodes.map((node) => [node, node]))

    for (let level = 0; level < 10; level++) {
        const community = moveUnits(units, cap, twiceTotal)

        if ([...community.entries()].every(([id, target]) => id === target)) {
            break
        }

        for (const [node, unit] of membership) {
            membership.set(node, community.get(unit) as string)
        }

        const next = new Map<string, Unit>()

        for (const [id, unit] of units) {
            const target = community.get(id) as string
            const merged = next.get(target) ?? {
                size: 0,
                inner: 0,
                links: new Map<string, number>(),
            }
            merged.size += unit.size
            merged.inner += unit.inner

            for (const [other, weight] of unit.links) {
                const otherTarget = community.get(other) as string

                if (otherTarget === target) {
                    merged.inner += weight / 2
                } else {
                    merged.links.set(otherTarget, (merged.links.get(otherTarget) ?? 0) + weight)
                }
            }

            next.set(target, merged)
        }

        units = next
    }

    return membership
}

const absorbSmall = (community: Map<string, string>, weights: Map<string, Map<string, number>>) => {
    for (let round = 0; round < 10; round++) {
        const members = new Map<string, string[]>()

        for (const [node, id] of community) {
            members.set(id, [...members.get(id) ?? [], node])
        }

        const small = [...members.entries()].filter(([, nodes]) => nodes.length < smallest)
            .sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]))
        let changed = false

        for (const [id, nodes] of small) {
            const links = new Map<string, number>()

            for (const node of nodes) {
                for (const [other, weight] of weights.get(node) as Map<string, number>) {
                    const target = community.get(other) as string

                    if (target !== id) {
                        links.set(target, (links.get(target) ?? 0) + weight)
                    }
                }
            }

            const target = [...links.entries()].sort((a, b) => b[1] - a[1]
                || (members.get(b[0])?.length ?? 0) - (members.get(a[0])?.length ?? 0) || a[0].localeCompare(b[0]))[0]

            if (target === undefined) {
                continue
            }

            for (const node of nodes) {
                community.set(node, target[0])
            }

            members.set(target[0], [...members.get(target[0]) ?? [], ...nodes])
            members.delete(id)
            changed = true
        }

        if (! changed) {
            return
        }
    }
}

const labelFor = (tables: string[], weights: Map<string, Map<string, number>>): string => {
    const prefixes = new Map<string, number>()

    for (const table of tables) {
        const prefix = prefixOf(table)

        if (prefix !== null) {
            prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1)
        }
    }

    const [prefix, count] = [...prefixes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
        ?? [null, 0]

    if (prefix !== null && count >= 2 && count >= tables.length * 0.6) {
        return `${prefix}_*`
    }

    const inside = new Set(tables)
    const hub = [...tables].sort((a, b) => {
        const score = (table: string) => sum([...(weights.get(table) as Map<string, number>).entries()]
            .filter(([other]) => inside.has(other)).map(([, weight]) => weight))

        return score(b) - score(a) || a.localeCompare(b)
    })[0]

    return hub
}

export const groupTables = (tables: string[], links: RelationLink[]): RelationGroup[] => {
    const weights = neighbours(tables, links)
    const linked = tables.filter((table) => (weights.get(table) as Map<string, number>).size > 0)
    const alone = tables.filter((table) => (weights.get(table) as Map<string, number>).size === 0)
        .sort((a, b) => a.localeCompare(b))
    const community = communities(linked, weights)
    absorbSmall(community, weights)
    const members = new Map<string, string[]>()

    for (const table of linked) {
        const id = community.get(table) as string
        members.set(id, [...members.get(id) ?? [], table])
    }

    const used = new Map<string, number>()
    const groups: RelationGroup[] = [...members.values()]
        .map((names) => names.sort((a, b) => a.localeCompare(b)))
        .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
        .map((names) => {
            const base = labelFor(names, weights)
            const seen = (used.get(base) ?? 0) + 1
            used.set(base, seen)

            return {
                id: names[0],
                label: seen === 1 ? base : `${base} (${seen})`,
                tables: names,
                linked: true,
            }
        })

    if (alone.length > 0) {
        groups.push({
            id: alone[0],
            label: 'Without relations',
            tables: alone,
            linked: false,
        })
    }

    return groups
}
