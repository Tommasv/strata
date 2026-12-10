import pkg from 'node-sql-parser'

const parser = new pkg.Parser()

export type Dialect = 'mysql' | 'postgres' | 'sqlite'

const dialects: Record<Dialect, string[]> = {
    mysql: ['MySQL', 'MariaDB'],
    postgres: ['PostgresQL'],
    sqlite: ['Sqlite', 'MySQL'],
}

const attempt = <T>(dialect: Dialect, work: (database: string) => T): T | null => {
    for (const database of dialects[dialect]) {
        try {
            return work(database)
        } catch {
            continue
        }
    }

    return null
}

export type ParsedStatement = {
    ast: Record<string, unknown>
    database: string
}

export const parseWithDatabase = (sql: string, dialect: Dialect = 'mysql'): ParsedStatement | null =>
    attempt(dialect, (database) => {
        const ast = parser.astify(sql, {
            database,
        })

        return {
            ast: (Array.isArray(ast) ? ast[0] : ast) as unknown as Record<string, unknown>,
            database,
        }
    })

export const parseStatement = (sql: string, dialect: Dialect = 'mysql'): Record<string, unknown> | null =>
    parseWithDatabase(sql, dialect)?.ast ?? null

export const printStatement = (statement: ParsedStatement): string => parser.sqlify(statement.ast as never, {
    database: statement.database,
})

export type TableReference = {
    operation: string
    database: string | null
    table: string
}

export const tableReferences = (sql: string): TableReference[] | null => attempt('mysql', (database) => parser
    .tableList(sql, {
        database,
    })
    .map((entry) => {
        const [operation, schema, table] = entry.split('::')

        return {
            operation,
            database: schema === 'null' ? null : schema,
            table,
        }
    }))

export type SelectSource = {
    schema: string | null
    table: string
    columns: string[] | null
}

const nameOf = (value: unknown): string | null => {
    if (typeof value === 'string') {
        return value
    }

    const inner = (value as {
        expr?: {
            value?: unknown
        }
    } | null)?.expr?.value

    return typeof inner === 'string' ? inner : null
}

const plainColumn = (item: Record<string, unknown>): string | null => {
    const expr = item.expr as Record<string, unknown> | undefined

    if (expr?.type !== 'column_ref') {
        return null
    }

    const column = nameOf(expr.column)
    const alias = nameOf(item.as)

    return column !== null && (alias === null || alias === column) ? column : null
}

export const singleTableSelect = (sql: string, dialect: Dialect): SelectSource | null => {
    const ast = parseStatement(sql, dialect)
    const from = ast?.from as Array<Record<string, unknown>> | null | undefined

    if (
        ast?.type !== 'select'
        || ! Array.isArray(from)
        || from.length !== 1
        || typeof from[0].table !== 'string'
        || from[0].join !== undefined
        || ast.with !== null && ast.with !== undefined
        || (ast.distinct !== null && ast.distinct !== undefined
            && (ast.distinct as {
                type?: unknown
            }).type !== null)
        || ast.having !== null && ast.having !== undefined
        || (ast.groupby !== null && ast.groupby !== undefined
            && (ast.groupby as {
                columns?: unknown
            }).columns !== null)
        || ast._next !== undefined && ast._next !== null
    ) {
        return null
    }

    const items = ast.columns as Array<Record<string, unknown>>
    const star = items.length === 1 && plainColumn(items[0]) === '*'
    const columns = items.map(plainColumn)

    if (! star && columns.some((column) => column === null || column === '*')) {
        return null
    }

    return {
        schema: typeof from[0].db === 'string' ? from[0].db : null,
        table: from[0].table,
        columns: star ? null : columns as string[],
    }
}
