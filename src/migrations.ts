import type { Engine } from './drivers/engine.js'
import type { CellValue, Row } from './drivers/types.js'

export type Migration = {
    name: string
    executedAt: string | null
}

export type MigrationLog = {
    tool: string
    table: string
    migrations: Migration[]
    limited: boolean
}

type Tool = {
    tool: string
    table: string
    required: string[]
    sort: string[]
    name: (row: Row) => string
    executedAt: string[]
}

const text = (value: CellValue | undefined): string =>
    value === null || value === undefined || typeof value === 'object' ? '' : String(value)

const tools: Tool[] = [
    {
        tool: 'Doctrine Migrations',
        table: 'doctrine_migration_versions',
        required: ['version'],
        sort: ['executed_at', 'version'],
        name: (row) => text(row.version),
        executedAt: ['executed_at'],
    },
    {
        tool: 'Doctrine Migrations',
        table: 'migration_versions',
        required: ['version'],
        sort: ['executed_at', 'version'],
        name: (row) => text(row.version),
        executedAt: ['executed_at'],
    },
    {
        tool: 'Nextras Migrations',
        table: 'migrations',
        required: ['group', 'file', 'executed'],
        sort: ['executed', 'id'],
        name: (row) => `${text(row.group)}/${text(row.file)}`,
        executedAt: ['executed'],
    },
    {
        tool: 'Phinx',
        table: 'phinxlog',
        required: ['version'],
        sort: ['end_time', 'start_time', 'version'],
        name: (row) => [text(row.version), text(row.migration_name)].filter((part) => part !== '').join(' '),
        executedAt: ['end_time', 'start_time'],
    },
    {
        tool: 'Laravel',
        table: 'migrations',
        required: ['migration', 'batch'],
        sort: ['id'],
        name: (row) => text(row.migration),
        executedAt: [],
    },
]

const limit = 500

export const readMigrations = async (
    engine: Engine,
    database: string,
    timeoutSeconds: number,
): Promise<MigrationLog | null> => {
    const tables = new Set((await engine.listTables(database)).map((table) => table.name))

    for (const tool of tools.filter((candidate) => tables.has(candidate.table))) {
        const structure = await engine.describeTable(database, tool.table)
        const columns = new Set(structure.columns.map((column) => column.name))

        if (! tool.required.every((column) => columns.has(column))) {
            continue
        }

        const page = await engine.readRows(database, structure, {
            filters: [],
            sort: tool.sort.find((column) => columns.has(column)) ?? null,
            direction: 'desc',
            limit,
            offset: 0,
            after: null,
        }, timeoutSeconds)
        const executed = tool.executedAt.filter((column) => columns.has(column))

        return {
            tool: tool.tool,
            table: tool.table,
            migrations: page.rows.map((row) => ({
                name: tool.name(row),
                executedAt: executed.map((column) => text(row[column])).find((value) => value !== '') ?? null,
            })),
            limited: page.hasMore,
        }
    }

    return null
}
