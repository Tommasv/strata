import { parseStatement, type Dialect } from '../parse.js'

export type ColumnRef = {
    table: string | null
    column: string
}

export type LiteralKind = 'number' | 'string' | 'null' | 'column' | 'other'

export type Predicate = ColumnRef & {
    kind: 'eq' | 'in' | 'range' | 'like' | 'null' | 'other'
    functionName: string | null
    leadingWildcard: boolean
    literal: LiteralKind
    value: string | null
    inOr: boolean
}

export type JoinPair = {
    left: ColumnRef
    right: ColumnRef
}

export type TableRef = {
    name: string
    alias: string | null
    database: string | null
}

export type QueryShape = {
    type: string
    tables: TableRef[]
    predicates: Predicate[]
    joins: JoinPair[]
    orderBy: ColumnRef[]
    groupBy: ColumnRef[]
    selectStar: string[]
    distinct: boolean
    offset: number | null
    limit: number | null
    orAcrossColumns: boolean
    notInSubquery: boolean
}

type Node = Record<string, unknown>

export const emptyShape = (): QueryShape => ({
    type: 'unknown',
    tables: [],
    predicates: [],
    joins: [],
    orderBy: [],
    groupBy: [],
    selectStar: [],
    distinct: false,
    offset: null,
    limit: null,
    orAcrossColumns: false,
    notInSubquery: false,
})

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && ! Array.isArray(value)

const columnName = (value: unknown): string | null => {
    if (typeof value === 'string') {
        return value
    }

    if (isNode(value) && isNode(value.expr) && typeof value.expr.value === 'string') {
        return value.expr.value
    }

    return null
}

const functionName = (node: Node): string => {
    const name = node.name

    if (typeof name === 'string') {
        return name.toUpperCase()
    }

    if (isNode(name) && Array.isArray(name.name)) {
        return name.name.map((part: Node) => String(part.value)).join('.').toUpperCase()
    }

    return 'FUNCTION'
}

export type ColumnResolver = (column: string) => string | null

const literalKind = (node: unknown): LiteralKind => {
    if (! isNode(node)) {
        return 'other'
    }

    if (node.type === 'number') {
        return 'number'
    }

    if (['single_quote_string', 'double_quote_string', 'string', 'natural_string', 'hex_string'].includes(
        String(node.type),
    )) {
        return 'string'
    }

    if (node.type === 'null') {
        return 'null'
    }

    if (node.type === 'column_ref') {
        return 'column'
    }

    if (node.type === 'expr_list' && Array.isArray(node.value) && node.value.length > 0) {
        const kinds = new Set(node.value.map(literalKind))

        return kinds.size === 1 ? [...kinds][0] : 'other'
    }

    return 'other'
}

type Operand = ColumnRef & {
    functionName: string | null
}

const kindOf = (operator: string): Predicate['kind'] => {
    switch (operator) {
        case '=':
        case '<=>':
            return 'eq'
        case 'IN':
            return 'in'
        case '>':
        case '<':
        case '>=':
        case '<=':
        case 'BETWEEN':
            return 'range'
        case 'LIKE':
            return 'like'
        case 'IS':
            return 'null'
        default:
            return 'other'
    }
}

const swapped: Record<string, string> = {
    '>': '<',
    '<': '>',
    '>=': '<=',
    '<=': '>=',
}

export const analyzeShape = (sql: string, resolve: ColumnResolver, dialect: Dialect = 'mysql'): QueryShape | null => {
    const ast = parseStatement(sql, dialect)

    if (ast === null) {
        return null
    }

    const type = String(ast.type)
    const from = (Array.isArray(ast.from) ? ast.from : Array.isArray(ast.table) ? ast.table : []) as Node[]
    const tables: TableRef[] = from
        .filter((item) => typeof item.table === 'string')
        .map((item) => ({
            name: dialect === 'postgres' && typeof item.db === 'string' && item.db !== 'public'
                ? `${item.db}.${String(item.table)}`
                : String(item.table),
            alias: typeof item.as === 'string' ? item.as : null,
            database: typeof item.db === 'string' ? item.db : null,
        }))
    const aliasMap = new Map<string, string>()

    for (const table of tables) {
        aliasMap.set(table.name, table.name)

        if (table.alias !== null) {
            aliasMap.set(table.alias, table.name)
        }
    }

    const reference = (node: Node): ColumnRef | null => {
        const column = columnName(node.column)

        if (column === null || column === '*') {
            return null
        }

        const qualifier = typeof node.table === 'string' ? node.table : null

        if (qualifier !== null) {
            return {
                table: aliasMap.get(qualifier) ?? null,
                column,
            }
        }

        return {
            table: tables.length === 1 ? tables[0].name : resolve(column),
            column,
        }
    }

    const operand = (node: unknown): Operand | null => {
        if (! isNode(node)) {
            return null
        }

        if (node.type === 'column_ref') {
            const ref = reference(node)

            return ref === null
                ? null
                : {
                    ...ref,
                    functionName: null,
                }
        }

        if (node.type === 'function' || node.type === 'aggr_func' || node.type === 'cast') {
            const args = isNode(node.args) && Array.isArray(node.args.value) ? node.args.value as unknown[]
                : node.type === 'cast' ? [node.expr] : isNode(node.args) ? [node.args.expr] : []
            const inner = args.map(operand).find((item) => item !== null)

            return inner === undefined || inner === null
                ? null
                : {
                    ...inner,
                    functionName: node.type === 'cast' ? 'CAST' : functionName(node),
                }
        }

        return null
    }

    const predicates: Predicate[] = []
    const joins: JoinPair[] = []
    let orAcrossColumns = false
    let notInSubquery = false

    const comparison = (node: Node, inOr: boolean) => {
        const operator = String(node.operator).toUpperCase()

        if (operator === 'NOT IN' && isNode(node.right) && Array.isArray(node.right.value)
            && node.right.value.some((item: Node) => isNode(item) && 'ast' in item)) {
            notInSubquery = true
        }

        let left = operand(node.left)
        let right = operand(node.right)
        let effective = operator
        let literalSide: unknown = node.right

        if (left === null && right !== null) {
            left = right
            right = null
            effective = swapped[operator] ?? operator
            literalSide = node.left
        }

        if (left === null) {
            return
        }

        if (right !== null && right.functionName === null && left.functionName === null && operator === '=') {
            joins.push({
                left: {
                    table: left.table,
                    column: left.column,
                },
                right: {
                    table: right.table,
                    column: right.column,
                },
            })

            return
        }

        const value = isNode(literalSide) && (typeof literalSide.value === 'string'
            || typeof literalSide.value === 'number') ? String(literalSide.value) : null
        const pattern = value ?? ''
        predicates.push({
            table: left.table,
            column: left.column,
            kind: kindOf(effective),
            functionName: left.functionName,
            leadingWildcard: effective === 'LIKE' && /^[%_]/.test(pattern),
            literal: literalKind(literalSide),
            value,
            inOr,
        })
    }

    const columnsOf = (node: unknown): Set<string> => {
        const result = new Set<string>()
        const visit = (item: unknown) => {
            if (Array.isArray(item)) {
                item.forEach(visit)

                return
            }

            if (! isNode(item)) {
                return
            }

            if (item.type === 'column_ref') {
                const ref = reference(item)

                if (ref !== null) {
                    result.add(`${ref.table}.${ref.column}`)
                }

                return
            }

            Object.values(item).forEach(visit)
        }

        visit(node)

        return result
    }

    const walk = (node: unknown, inOr: boolean) => {
        if (! isNode(node) || node.type !== 'binary_expr') {
            return
        }

        const operator = String(node.operator).toUpperCase()

        if (operator === 'AND') {
            walk(node.left, inOr)
            walk(node.right, inOr)

            return
        }

        if (operator === 'OR') {
            const left = columnsOf(node.left)
            const right = columnsOf(node.right)

            if ([...left].some((item) => ! right.has(item)) || [...right].some((item) => ! left.has(item))) {
                orAcrossColumns = true
            }

            walk(node.left, true)
            walk(node.right, true)

            return
        }

        comparison(node, inOr)
    }

    walk(ast.where, false)

    for (const item of from) {
        walk(item.on, false)
    }

    const refs = (items: unknown): ColumnRef[] => (Array.isArray(items) ? items : [])
        .map((item: Node) => isNode(item.expr) ? item.expr : item)
        .filter((item: Node) => isNode(item) && item.type === 'column_ref')
        .map((item: Node) => reference(item))
        .filter((item): item is ColumnRef => item !== null)
    const groupBy = isNode(ast.groupby) ? refs(ast.groupby.columns) : refs(ast.groupby)
    const columns = Array.isArray(ast.columns) ? ast.columns as Node[] : []
    const selectStar = columns
        .map((item) => isNode(item.expr) ? item.expr : item)
        .filter((item) => item.type === 'column_ref' && columnName(item.column) === '*')
        .flatMap((item) => typeof item.table === 'string'
            ? [aliasMap.get(item.table) ?? item.table]
            : tables.map((table) => table.name))
    let offset: number | null = null
    let limit: number | null = null

    if (isNode(ast.limit) && Array.isArray(ast.limit.value)) {
        const values = (ast.limit.value as Node[]).map((item) => Number(item.value))

        if (values.length === 2) {
            [offset, limit] = ast.limit.seperator === ',' ? [values[0], values[1]] : [values[1], values[0]]
        } else if (values.length === 1) {
            limit = values[0]
        }
    }

    return {
        type,
        tables,
        predicates,
        joins,
        orderBy: refs(ast.orderby),
        groupBy,
        selectStar: [...new Set(selectStar)],
        distinct: ast.distinct !== null && ast.distinct !== undefined,
        offset,
        limit,
        orAcrossColumns,
        notInSubquery,
    }
}
