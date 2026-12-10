export type DatabaseSummary = {
    name: string
    tables: number
    sizeBytes: number
    estimatedRows: number
    charset: string
    collation: string
    writable: boolean
    writeBlockReason: string | null
    system: boolean
}

export type TableSummary = {
    name: string
    schema: string | null
    type: 'table' | 'view' | 'sequence'
    engine: string | null
    collation: string | null
    estimatedRows: number
    sizeBytes: number
    autoIncrement: number | null
    comment: string
}

export type Column = {
    name: string
    position: number
    dataType: string
    columnType: string
    nullable: boolean
    defaultValue: string | null
    key: string
    extra: string
    generated: boolean
    expression?: string
    collation: string | null
    octetLength: number | null
    comment: string
    options?: string[]
}

export type Index = {
    name: string
    primary: boolean
    unique: boolean
    type: string
    columns: string[]
    subParts: Array<number | null>
    cardinality: number | null
}

export type ForeignKey = {
    name: string
    table: string
    columns: string[]
    referencedDatabase: string
    referencedTable: string
    referencedColumns: string[]
    onUpdate: string
    onDelete: string
    inferred: boolean
}

export type TableStructure = {
    table: TableSummary
    columns: Column[]
    indexes: Index[]
    primaryKey: string[]
    foreignKeys: ForeignKey[]
    referencedBy: ForeignKey[]
    checks: CheckConstraint[]
    createSql: string
}

export type CheckConstraint = {
    name: string
    expression: string
}

export type FilterOperator =
    | 'eq'
    | 'neq'
    | 'contains'
    | 'startsWith'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'null'
    | 'notNull'
    | 'in'
    | 'notIn'
    | 'between'

export type Filter = {
    column: string
    operator: FilterOperator
    value?: string | string[]
}

export type RowsRequest = {
    filters: Filter[]
    sort: string | null
    direction: 'asc' | 'desc'
    limit: number
    offset: number
    after: unknown[] | null
}

export type CellValue = string | number | boolean | null | {
    binary: true
    length: number
    hex: string
}

export type Row = Record<string, CellValue>

export type ValueCounts = {
    values: Array<{
        value: CellValue
        count: number
    }>
    more: boolean
}

export type ValueRange = {
    min: CellValue
    max: CellValue
}

export type RowsPage = {
    columns: string[]
    rows: Row[]
    primaryKey: string[]
    hasMore: boolean
    nextCursor: unknown[] | null
    estimatedRows: number
    sql: string
}

export type QueryResult = {
    statement: string
    columns: string[]
    rows: Row[]
    rowCount: number
    truncated: boolean
    affectedRows: number | null
    insertId: number | null
    durationMs: number
    error: string | null
    editable?: {
        table: string
        primaryKey: string[]
    }
}

export type Relations = {
    tables: Array<{
        name: string
        columns: string[]
        primaryKey: string[]
    }>
    foreignKeys: ForeignKey[]
}

export type Collation = {
    name: string
    charset: string
    isDefault: boolean
}

export type Reference = {
    table: string
    columns: string[]
    count: number
    limited: boolean
    inferred: boolean
}

export type Mutation = {
    action: 'insert' | 'update' | 'delete'
    key: Record<string, unknown>
    values: Record<string, unknown>
    expected?: Record<string, unknown>
}

export type MutationResult = {
    sql: string
    affectedRows: number
    insertId: number | null
}

export type TableAction = 'drop' | 'truncate'

export type TablePlan = {
    statements: string[]
    tables: string[]
    cascaded: string[]
}

export type SearchHit = {
    table: string
    columns: string[]
    primaryKey: string[]
    rows: Row[]
    limited: boolean
    error: string | null
}

export type RunRequest = {
    database: string
    sql: string
    confirmed: boolean
    confirmText: string | undefined
}

export type RowFormat = 'csv' | 'json' | 'sql'

export type Compression = 'gzip' | 'zstd' | 'none'

export type DumpOptions = {
    content: 'all' | 'structure' | 'data'
    tables: TableSummary[] | null
}

export const wholeDump: DumpOptions = {
    content: 'all',
    tables: null,
}

export type ImportResult = {
    bytes: number
    tables: number
    durationMs: number
}

export type ImportProgress = {
    bytes: number
    table: string | null
    tables: number
    anonymizing?: boolean
    step?: 'saving' | 'replacing'
}

export type CatalogEntry = {
    database: string
    table: string
    type: 'table' | 'view'
    rows: number
}

export type DatabaseActivity = {
    name: string
    sizeBytes: number
    lastChange: string | null
    states: number
    stateBytes: number
}

export type ServerOverview = {
    version: string
    uptimeSeconds: number
    databases: DatabaseActivity[]
    stateBytes: number
    orphanStates: Array<{
        id: string
        name: string
        sourceDatabase: string
        sizeBytes: number
    }>
}

export type ServerVariable = {
    name: string
    value: string
    category: string | null
    description: string | null
    source: string | null
    defaultValue: string | null
    changed: boolean | null
}

export type MetricKind = 'count' | 'bytes' | 'percent' | 'seconds' | 'rate'

export type StatusMetric = {
    key: string
    label: string
    value: number | null
    kind: MetricKind
    detail: string | null
    warning: boolean
}

export type StatusValue = {
    name: string
    value: string
    group: string | null
}

export type ServerStatus = {
    metrics: StatusMetric[]
    values: StatusValue[]
}

export type ColumnSpec = {
    name: string
    type: string
    nullable: boolean
    defaultKind: 'none' | 'null' | 'value' | 'expression'
    defaultValue: string
    autoIncrement: boolean
    comment: string
    after: string | null
    generated?: {
        expression: string
        stored: boolean
    } | null
}

export type MaintenanceAction = 'check' | 'analyze' | 'optimize' | 'repair' | 'vacuum' | 'reindex'

export type MaintenanceResult = {
    sql: string
    messages: Array<{
        level: 'info' | 'warning' | 'error'
        text: string
    }>
}

export type ObjectKind = 'view' | 'trigger' | 'procedure' | 'function' | 'event'

export type DbObject = {
    kind: ObjectKind
    key: string
    name: string
    schema: string | null
    table: string | null
    detail: string
    sql: string | null
    hiddenBecause: string | null
    dropSql: string
}

export type ObjectList = {
    objects: DbObject[]
    notes: string[]
}

export type ObjectChange =
    | {
        action: 'create'
        kind: ObjectKind
        sql: string
    }
    | {
        action: 'replace'
        kind: ObjectKind
        key: string
        sql: string
    }
    | {
        action: 'drop'
        kind: ObjectKind
        key: string
    }

export type ObjectPlan = AlterPlan & {
    restore: string | null
    replaced: string | null
    fallback: string[] | null
    kind: ObjectKind | null
    key: string | null
}

export type CreateTableRequest = {
    name: string
    columns: ColumnSpec[]
    primaryKey: string[]
}

export type AlterRequest =
    | {
        operation: 'addColumn'
        column: ColumnSpec
    }
    | {
        operation: 'modifyColumn'
        original: string
        column: ColumnSpec
    }
    | {
        operation: 'dropColumn'
        column: string
    }
    | {
        operation: 'addIndex'
        name: string
        columns: string[]
        kind: 'index' | 'unique' | 'fulltext'
    }
    | {
        operation: 'dropIndex'
        name: string
    }
    | {
        operation: 'addForeignKey'
        name: string
        columns: string[]
        referencedTable: string
        referencedColumns: string[]
        onDelete: string
        onUpdate: string
    }
    | {
        operation: 'dropForeignKey'
        name: string
    }
    | {
        operation: 'addCheck'
        name: string
        expression: string
    }
    | {
        operation: 'dropCheck'
        name: string
    }
    | {
        operation: 'renameTable'
        name: string
    }
    | {
        operation: 'changeEngine'
        engine: string
    }
    | {
        operation: 'convertCollation'
        collation: string
    }
    | {
        operation: 'setTableComment'
        comment: string
    }
    | {
        operation: 'setAutoIncrement'
        value: number
    }
    | {
        operation: 'copyTable'
        name: string
        withData: boolean
        database?: string
    }
    | {
        operation: 'truncateTable'
    }
    | {
        operation: 'dropTable'
    }

export type AlterPlan = {
    sql: string
    statements: string[]
    destructive: boolean
}

export type TableChange = {
    table: string
    kind: 'added' | 'removed' | 'changed'
    details: string[]
}

export type SchemaDiff = {
    from: string
    to: string
    changes: TableChange[]
    statements: string[]
    unchanged: number
}

export type ChangedRow = {
    key: Row
    saved: Row
    current: Row
    columns: string[]
}

export type RowDiff = {
    table: string
    primaryKey: string[]
    columns: string[]
    counts: {
        added: number
        removed: number
        changed: number
    }
    added: Row[]
    removed: Row[]
    changed: ChangedRow[]
    limit: number
}

export type LiveQuery = {
    time: string
    thread: number
    database: string | null
    sql: string
}

export type QueryGroup = {
    pattern: string
    count: number
    sample: string
    database: string | null
    firstSeen: string
    lastSeen: string
    repeatedInBurst: boolean
}

export type LiveStatus = {
    active: boolean
    startedAt: string | null
    stopsAt: string | null
    queries: LiveQuery[]
    groups: QueryGroup[]
    truncated: boolean
    exact: boolean
    description: string
}

export type LiveWatcher = {
    startNotice: string
    start: (minutes: number) => Promise<void>
    stop: () => Promise<void>
    status: (database: string | null, limit: number) => Promise<LiveStatus>
}

export type SlowQuery = {
    time: string | null
    database: string | null
    calls: number
    totalMs: number
    maxMs: number
    rowsExamined: number | null
    rowsSent: number | null
    sql: string
}

export type SlowGroup = {
    pattern: string
    sample: string
    database: string | null
    count: number
    totalMs: number
    averageMs: number
    maxMs: number
    rowsExamined: number | null
    rowsSent: number | null
    lastSeen: string | null
}

export type SlowLogFormat = 'mariadb' | 'postgres'

export type SlowLogFile = {
    format: SlowLogFormat | null
    total: number
    groups: SlowGroup[]
}

export type SlowLogStatus = {
    available: boolean
    recording: boolean
    canRecord: boolean
    stopsAt: string | null
    finishedAt: string | null
    thresholdMs: number | null
    total: number
    groups: SlowGroup[]
    description: string
    notice: string | null
}

export type SlowRecording = {
    total: number
    groups: SlowGroup[]
    thresholdMs: number
    finishedAt: string
}

export type SlowLogWatcher = {
    startNotice: string | null
    start: (minutes: number, thresholdMs: number) => Promise<void>
    stop: () => Promise<void>
    status: () => Promise<SlowLogStatus>
}

export type ServerProcess = {
    id: number
    user: string
    host: string
    database: string | null
    command: string
    state: string | null
    seconds: number
    query: string | null
    transactionSeconds: number | null
    waiting: string | null
    blockedBy: number[]
    blockersGuessed: boolean
    own: boolean
}

export type GrantLevel = 'read' | 'write' | 'full'

export type UserDatabaseAccess = {
    database: string
    level: GrantLevel | 'owner' | 'custom'
    privileges: string[]
}

export type DatabaseUser = {
    name: string
    host: string | null
    login: boolean
    superuser: boolean
    attributes: string[]
    own: boolean
    databases: UserDatabaseAccess[]
    grants: string[]
}

export type UserChange =
    | {
        action: 'create'
        name: string
        host: string | null
        password: string
        database: string | null
        level: GrantLevel | null
    }
    | {
        action: 'password'
        name: string
        host: string | null
        password: string
    }
    | {
        action: 'grant'
        name: string
        host: string | null
        database: string
        level: GrantLevel | 'none'
    }
    | {
        action: 'drop'
        name: string
        host: string | null
    }

export type UserStep = {
    sql: string
    shown: string
    database: string | null
}
