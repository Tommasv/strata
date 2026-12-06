import type { EngineKind } from '../config.js'
import { parseWithDatabase, printStatement, type Dialect, type ParsedStatement } from '../parse.js'

type Node = Record<string, unknown>

const dialects: Record<EngineKind, Dialect> = {
    mariadb: 'mysql',
    postgres: 'postgres',
    sqlite: 'sqlite',
}

export const dialectOf = (engine: EngineKind): Dialect => dialects[engine]

const aggregates = new Set(['COUNT', 'SUM', 'MIN', 'MAX', 'AVG'])

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && ! Array.isArray(value)

const parseSelect = (sql: string, engine: EngineKind): ParsedStatement | null => {
    const parsed = parseWithDatabase(sql, dialects[engine])

    return parsed !== null && parsed.ast.type === 'select' && parsed.ast._next === undefined ? parsed : null
}

const visit = (root: unknown, action: (node: Node) => void): void => {
    if (Array.isArray(root)) {
        root.forEach((item) => visit(item, action))

        return
    }

    if (! isNode(root)) {
        return
    }

    action(root)
    Object.values(root).forEach((item) => visit(item, action))
}

const print = (parsed: ParsedStatement): string => {
    if (parsed.database === 'PostgresQL') {
        visit(parsed.ast, (node) => {
            if (node.type === 'column_ref' && isNode(node.column) && isNode(node.column.expr)
                && node.column.expr.type === 'default') {
                node.column.expr.type = 'double_quote_string'
            }
        })
    }

    return printStatement(parsed)
}

const columnName = (node: Node): string | null => {
    if (node.type !== 'column_ref') {
        return null
    }

    if (typeof node.column === 'string') {
        return node.column
    }

    return isNode(node.column) && isNode(node.column.expr) && typeof node.column.expr.value === 'string'
        ? node.column.expr.value
        : null
}

const functionName = (node: Node): string | null => {
    if (node.type !== 'function' || ! isNode(node.name) || ! Array.isArray(node.name.name)) {
        return null
    }

    return node.name.name.map((part: Node) => String(part.value)).join('.').toUpperCase()
}

const columnRef = (database: string, table: string, column: string): Node => ({
    type: 'column_ref',
    table,
    column: database === 'PostgresQL'
        ? {
            expr: {
                type: 'default',
                value: column,
            },
        }
        : column,
})

const sourceName = (item: Node): string | null => {
    if (typeof item.as === 'string') {
        return item.as
    }

    return typeof item.table === 'string' ? item.table : null
}

const singleTable = (select: Node): string | null => {
    const from = Array.isArray(select.from) ? select.from as Node[] : []

    return from.length === 1 ? sourceName(from[0]) : null
}

const sourceNames = (select: Node): Set<string> => new Set((Array.isArray(select.from) ? select.from as Node[] : [])
    .map(sourceName)
    .filter((name) => name !== null))

const subqueryOf = (node: unknown): Node | null => {
    if (! isNode(node) || node.type !== 'expr_list' || ! Array.isArray(node.value) || node.value.length !== 1) {
        return null
    }

    const [item] = node.value as unknown[]

    return isNode(item) && isNode(item.ast) && item.ast.type === 'select' ? item.ast : null
}

const both = (left: Node, right: Node): Node => ({
    type: 'binary_expr',
    operator: 'AND',
    left,
    right,
})

const conjuncts = (node: unknown): Node[] => {
    if (! isNode(node)) {
        return []
    }

    return node.type === 'binary_expr' && String(node.operator).toUpperCase() === 'AND' && node.parentheses !== true
        ? [...conjuncts(node.left), ...conjuncts(node.right)]
        : [node]
}

const disjuncts = (node: Node): Node[] => node.type === 'binary_expr' && String(node.operator).toUpperCase() === 'OR'
    ? [...disjuncts(node.left as Node), ...disjuncts(node.right as Node)].map((item) => ({
        ...item,
        parentheses: item.type === 'binary_expr' && String(item.operator).toUpperCase() === 'AND'
            ? false
            : item.parentheses,
    }))
    : [node]

const joinAll = (nodes: Node[]): Node | null => nodes.length === 0 ? null : nodes.reduce(both)

const replaceFirst = (root: unknown, build: (node: Node) => Node | null): boolean => {
    if (Array.isArray(root)) {
        return root.some((item) => replaceFirst(item, build))
    }

    if (! isNode(root)) {
        return false
    }

    for (const [key, value] of Object.entries(root)) {
        if (! isNode(value)) {
            if (Array.isArray(value) && replaceFirst(value, build)) {
                return true
            }

            continue
        }

        const replacement = build(value)

        if (replacement !== null) {
            root[key] = replacement

            return true
        }

        if (replaceFirst(value, build)) {
            return true
        }
    }

    return false
}

const replaceInWhere = (select: Node, build: (node: Node) => Node | null): boolean => {
    const holder: Node = {
        where: select.where,
    }
    const replaced = replaceFirst(holder, build)
    select.where = holder.where

    return replaced
}

const transform = (value: unknown, change: (node: Node) => Node | null): unknown => {
    if (Array.isArray(value)) {
        return value.map((item) => transform(item, change))
    }

    if (! isNode(value)) {
        return value
    }

    return change(value)
        ?? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transform(item, change)]))
}

const hasLimit = (select: Node): boolean => isNode(select.limit) && Array.isArray(select.limit.value)
    && select.limit.value.length > 0

export const notExistsRewrite = (sql: string, engine: EngineKind): string | null => {
    const parsed = parseSelect(sql, engine)

    if (parsed === null) {
        return null
    }

    const outer = singleTable(parsed.ast)
    const replaced = replaceInWhere(parsed.ast, (node) => {
        const inner = node.type === 'binary_expr' && String(node.operator).toUpperCase() === 'NOT IN'
            ? subqueryOf(node.right)
            : null

        if (inner === null || ! isNode(node.left) || node.left.type !== 'column_ref') {
            return null
        }

        const innerTable = singleTable(inner)
        const columns = Array.isArray(inner.columns) ? inner.columns as Node[] : []
        const selected = columns.length === 1 && isNode(columns[0].expr) && columns[0].expr.type === 'column_ref'
            ? columns[0]
            : null
        const outerTable = typeof node.left.table === 'string' ? node.left.table : outer

        if (innerTable === null || selected === null || outerTable === null || outerTable === innerTable
            || inner.distinct === 'DISTINCT' || isNode(inner.groupby) || hasLimit(inner)) {
            return null
        }

        const innerColumn = selected.expr as Node
        const condition: Node = {
            type: 'binary_expr',
            operator: '=',
            left: {
                ...innerColumn,
                table: innerColumn.table ?? innerTable,
            },
            right: {
                ...node.left,
                table: outerTable,
            },
        }
        selected.expr = {
            type: 'number',
            value: 1,
        }
        inner.where = isNode(inner.where)
            ? both({
                ...inner.where,
                parentheses: true,
            }, condition)
            : condition

        return {
            type: 'unary_expr',
            operator: 'NOT EXISTS',
            expr: {
                ast: inner,
                parentheses: true,
            },
        }
    })

    return replaced ? print(parsed) : null
}

export const unionRewrite = (sql: string, engine: EngineKind): string | null => {
    const parsed = parseSelect(sql, engine)

    if (parsed === null || ! isNode(parsed.ast.where) || isNode(parsed.ast.groupby) || isNode(parsed.ast.having)
        || Array.isArray(parsed.ast.orderby) || hasLimit(parsed.ast) || isNode(parsed.ast.with)) {
        return null
    }

    const parts = conjuncts(parsed.ast.where)
    const alternatives = parts.filter((part) => part.type === 'binary_expr'
        && String(part.operator).toUpperCase() === 'OR')

    if (alternatives.length !== 1) {
        return null
    }

    const rest = parts.filter((part) => part !== alternatives[0])
    const branches = disjuncts(alternatives[0]).map((branch) => ({
        ...structuredClone(parsed.ast),
        where: joinAll([branch, ...rest].map((part) => structuredClone(part))),
    }))

    for (let index = 0; index < branches.length - 1; index++) {
        Object.assign(branches[index], {
            _next: branches[index + 1],
            set_op: 'union',
        })
    }

    return print({
        ast: branches[0],
        database: parsed.database,
    })
}

const refersTo = (node: unknown, names: Set<string>): boolean => {
    let found = false
    visit(node, (item) => {
        if (item.type === 'column_ref' && typeof item.table === 'string' && names.has(item.table)) {
            found = true
        }
    })

    return found
}

export const joinRewrite = (sql: string, engine: EngineKind): string | null => {
    const parsed = parseSelect(sql, engine)

    if (parsed === null || ! Array.isArray(parsed.ast.columns) || ! Array.isArray(parsed.ast.from)) {
        return null
    }

    const outerNames = sourceNames(parsed.ast)
    const from = parsed.ast.from as Node[]
    let joined = 0

    for (const item of parsed.ast.columns as Node[]) {
        const inner = isNode(item.expr) && isNode(item.expr.ast) && item.expr.ast.type === 'select'
            ? item.expr.ast
            : null
        const innerTable = inner === null ? null : singleTable(inner)
        const columns = inner !== null && Array.isArray(inner.columns) ? inner.columns as Node[] : []
        const aggregate = columns.length === 1 && isNode(columns[0].expr) && columns[0].expr.type === 'aggr_func'
            && aggregates.has(String(columns[0].expr.name).toUpperCase())
            ? columns[0]
            : null

        if (inner === null || innerTable === null || aggregate === null || outerNames.has(innerTable)
            || isNode(inner.groupby) || isNode(inner.having) || hasLimit(inner)) {
            continue
        }

        const correlated = conjuncts(inner.where).filter((part) => refersTo(part, outerNames))
        const correlation = correlated.length === 1 ? correlated[0] : null
        const sides = correlation !== null && correlation.type === 'binary_expr' && correlation.operator === '='
            && isNode(correlation.left) && isNode(correlation.right)
            ? [correlation.left, correlation.right]
            : []
        const outerSide = sides.find((side) => side.type === 'column_ref' && typeof side.table === 'string'
            && outerNames.has(side.table))
        const innerSide = sides.find((side) => side !== outerSide && side.type === 'column_ref'
            && (side.table === null || side.table === undefined || side.table === innerTable))

        if (outerSide === undefined || innerSide === undefined) {
            continue
        }

        joined++
        const alias = `agg_${joined}`
        const derived: Node = {
            ...inner,
            columns: [{
                ...aggregate,
                expr: {
                    ...innerSide,
                    table: innerTable,
                },
                as: 'agg_key',
            }, {
                ...aggregate,
                as: 'agg_value',
            }],
            where: joinAll(conjuncts(inner.where).filter((part) => part !== correlation)),
            groupby: {
                columns: [{
                    ...innerSide,
                    table: innerTable,
                }],
            },
        }
        const value = columnRef(parsed.database, alias, 'agg_value')
        item.expr = String((aggregate.expr as Node).name).toUpperCase() === 'COUNT'
            ? {
                type: 'function',
                name: {
                    name: [{
                        type: 'default',
                        value: 'COALESCE',
                    }],
                },
                args: {
                    type: 'expr_list',
                    value: [value, {
                        type: 'number',
                        value: 0,
                    }],
                },
            }
            : value
        from.push({
            expr: {
                ast: derived,
                parentheses: true,
            },
            as: alias,
            join: 'LEFT JOIN',
            on: {
                type: 'binary_expr',
                operator: '=',
                left: columnRef(parsed.database, alias, 'agg_key'),
                right: outerSide,
            },
        })
    }

    return joined > 0 ? print(parsed) : null
}

const findOperand = (node: Node, match: (operand: Node) => Node | null): Node | null => {
    if (node.type !== 'binary_expr') {
        return null
    }

    for (const side of [node.left, node.right]) {
        const found = isNode(side) ? match(side) : null

        if (found !== null) {
            return found
        }
    }

    return null
}

export const conditionRewrite = (
    sql: string,
    engine: EngineKind,
    column: string,
    wrapper: string,
    condition: string,
): string | null => {
    const parsed = parseSelect(sql, engine)
    const replacement = parseWithDatabase(`SELECT 1 FROM t WHERE ${condition}`, dialects[engine])

    if (parsed === null || replacement === null || ! isNode(replacement.ast.where)) {
        return null
    }

    const replaced = replaceInWhere(parsed.ast, (node) => {
        const wrapped = findOperand(node, (operand) => {
            const args = isNode(operand.args) && Array.isArray(operand.args.value) ? operand.args.value as Node[] : []

            return functionName(operand) === wrapper && args.length === 1 && columnName(args[0]) === column
                ? args[0]
                : null
        })

        if (wrapped === null) {
            return null
        }

        const result = transform(replacement.ast.where, (item) => columnName(item) === column
            || (item.type === 'double_quote_string' && item.value === column)
            ? structuredClone(wrapped)
            : null) as Node

        return {
            ...result,
            parentheses: true,
        }
    })

    return replaced ? print(parsed) : null
}

export const quotedValueRewrite = (sql: string, engine: EngineKind, column: string): string | null => {
    const parsed = parseSelect(sql, engine)

    if (parsed === null) {
        return null
    }

    const replaced = replaceInWhere(parsed.ast, (node) => {
        const compared = findOperand(node, (operand) => columnName(operand) === column ? operand : null)
        const number = [node.left, node.right].find((side) => isNode(side) && side.type === 'number')

        if (compared === null || ! isNode(number)) {
            return null
        }

        return {
            ...node,
            [node.left === number ? 'left' : 'right']: {
                type: 'single_quote_string',
                value: String(number.value),
            },
        }
    })

    return replaced ? print(parsed) : null
}
