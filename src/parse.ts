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

export const parseStatement = (sql: string, dialect: Dialect = 'mysql'): Record<string, unknown> | null =>
    attempt(dialect, (database) => {
        const ast = parser.astify(sql, {
            database,
        })

        return (Array.isArray(ast) ? ast[0] : ast) as unknown as Record<string, unknown>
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
