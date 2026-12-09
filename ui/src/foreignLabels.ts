import { base, get, post, type ForeignKey, type RowsPage, type TableStructure } from './api.js'
import { labelColumnOf } from './fieldKind.js'

export type ForeignOption = {
    value: string
    label: string
}

const targets = new Map<string, Promise<string | null>>()

const targetOf = (connection: string, key: ForeignKey): string =>
    `${base(connection, key.referencedDatabase)}/tables/${encodeURIComponent(key.referencedTable)}`

const labelColumn = (connection: string, key: ForeignKey): Promise<string | null> => {
    const target = targetOf(connection, key)
    const cached = targets.get(target)

    if (cached !== undefined) {
        return cached
    }

    const loaded = get<TableStructure>(target)
        .then((structure) => labelColumnOf(structure.columns, key.referencedColumns[0]))
        .catch(() => null)
    targets.set(target, loaded)

    return loaded
}

const optionsFrom = (page: RowsPage, keyColumn: string, label: string): ForeignOption[] => page.rows
    .filter((row) => row[keyColumn] !== null)
    .map((row) => ({
        value: String(row[keyColumn]),
        label: row[label] === null ? '' : String(row[label]).slice(0, 80),
    }))

export const foreignLabels = async (connection: string, key: ForeignKey, values: string[]):
    Promise<Record<string, string>> => {
    const label = await labelColumn(connection, key)
    const keyColumn = key.referencedColumns[0]

    if (label === null || values.length === 0) {
        return {}
    }

    const page = await post<RowsPage>(`${targetOf(connection, key)}/rows`, {
        filters: [
            {
                column: keyColumn,
                operator: 'in',
                value: values,
            },
        ],
        limit: values.length,
    })

    return Object.fromEntries(optionsFrom(page, keyColumn, label).map((option) => [option.value, option.label]))
}

export const searchForeign = async (connection: string, key: ForeignKey, term: string): Promise<ForeignOption[]> => {
    const label = await labelColumn(connection, key)
    const keyColumn = key.referencedColumns[0]

    if (label === null) {
        return []
    }

    const page = await post<RowsPage>(`${targetOf(connection, key)}/rows`, {
        filters: [
            {
                column: label,
                operator: 'contains',
                value: term,
            },
        ],
        sort: label,
        limit: 50,
    })

    return optionsFrom(page, keyColumn, label)
}
