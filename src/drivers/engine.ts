import type { Readable } from 'node:stream'
import type { AdvisorReport } from '../advisor/types.js'
import type { AnonymizeReport, AnonymizeResult, ColumnSamples, RuleResolver, SourcedRule } from './anonymize.js'
import type { ConnectionConfig, EngineKind } from '../config.js'
import type { ReplacePlan, ReplaceRequest } from './replace.js'
import type {
    AlterPlan,
    AlterRequest,
    CreateTableRequest,
    DbObject,
    ObjectChange,
    MaintenanceAction,
    MaintenanceResult,
    ObjectKind,
    ObjectList,
    ObjectPlan,
    CatalogEntry,
    Collation,
    Column,
    Compression,
    DatabaseSummary,
    DatabaseUser,
    DumpOptions,
    Filter,
    ValueCounts,
    ValueRange,
    LiveWatcher,
    SlowLogWatcher,
    ImportProgress,
    ImportResult,
    Mutation,
    MutationResult,
    QueryResult,
    Reference,
    Relations,
    Row,
    RowDiff,
    RowFormat,
    RowsPage,
    RowsRequest,
    RunRequest,
    SchemaDiff,
    SearchHit,
    ServerOverview,
    ServerProcess,
    ServerStatus,
    ServerVariable,
    TableAction,
    TablePlan,
    TableStructure,
    TableSummary,
    UserChange,
} from './types.js'

export type EngineFeatures = {
    schemas: boolean
    collations: boolean
    structureEditing: boolean
    liveQueries: boolean
    schemaCompare: boolean
    rowCompare: boolean
    duplicate: boolean
    rename: boolean
    anonymize: boolean
    ignoreForeignKeys: boolean
    slowQueries: boolean
    processes: boolean
    users: boolean
}

export type StateTable = {
    name: string
}

export type StateSummary = {
    id: string
    name: string
    note: string
    kind: 'manual' | 'auto' | 'branch'
    sourceDatabase: string
    createdAt: string
    complete: boolean
    storageDatabase: string
    sizeBytes: number
    tables: StateTable[]
    instant?: boolean
}

export type Journal = (step: string, detail: Record<string, unknown>) => void

export type Progress = (step: string, table: string | null, done: number, total: number) => void

export type StateTask = {
    journal: Journal
    progress: Progress
    isCancelled: () => boolean
}

export type SaveStateRequest = {
    database: string
    name: string
    note: string
    kind: StateSummary['kind']
    id: string
}

export type RestoreStateRequest = {
    database: string
    snapshot: StateSummary
    autoId: string
    autoName: string
    autoKind: StateSummary['kind']
}

export type TableComparison = {
    table: string
    savedRows: number | null
    currentRows: number | null
    schemaChanged: boolean
}

export type Session = {
    id: number
    user: string
    host: string
    command: string
    time: number
    state: string | null
}

export type AnonymizeColumnRule = SourcedRule

export type AnonymizedImport = ImportResult & {
    anonymized: AnonymizeReport
}

export type StateDriver = {
    list: () => Promise<StateSummary[]>
    databaseSize: (database: string) => Promise<number>
    save: (request: SaveStateRequest, task: StateTask) => Promise<void>
    undoSave: (storage: string) => Promise<void>
    restore: (request: RestoreStateRequest, task: StateTask) => Promise<void>
    prepare?: (snapshot: StateSummary, isCancelled: () => boolean) => Promise<void>
    undoRestore: (database: string, detail: Record<string, unknown>) => Promise<void>
    drop: (snapshot: StateSummary) => Promise<void>
    compare: (snapshot: StateSummary, against: StateSummary | null) => Promise<TableComparison[]>
    sessions: (database: string) => Promise<Session[]>
    duplicate: (source: string, target: string, rules: AnonymizeColumnRule[] | null, task: StateTask)
    => Promise<AnonymizeResult | null>
    undoDuplicate: (target: string) => Promise<void>
    rename: (source: string, target: string) => Promise<void>
}

export type AdviseRequest = {
    database: string
    sql: string
    analyze: boolean
}

export type TriedIndex = {
    table: string
    indexName: string
}

export type Engine = {
    kind: EngineKind
    label: string
    config: ConnectionConfig
    features: EngineFeatures
    listDatabases: () => Promise<DatabaseSummary[]>
    databaseExists: (database: string) => Promise<boolean>
    listCollations: () => Promise<Collation[]>
    createDatabase: (name: string, collation: string | null) => Promise<void>
    listTables: (database: string) => Promise<TableSummary[]>
    listColumns: (database: string) => Promise<Map<string, Column[]>>
    describeTable: (database: string, table: string) => Promise<TableStructure>
    relations: (database: string) => Promise<Relations>
    readRows: (database: string, structure: TableStructure, request: RowsRequest, timeoutSeconds: number)
    => Promise<RowsPage>
    countRows: (database: string, structure: TableStructure, filters: Filter[], timeoutSeconds: number)
    => Promise<number>
    valueCounts: (database: string, structure: TableStructure, column: string, filters: Filter[],
        timeoutSeconds: number) => Promise<ValueCounts>
    valueRange: (database: string, structure: TableStructure, column: string, filters: Filter[],
        timeoutSeconds: number) => Promise<ValueRange>
    referencingRows: (database: string, structure: TableStructure, row: Row, timeoutSeconds: number)
    => Promise<Reference[]>
    previewMutation: (database: string, structure: TableStructure, mutation: Mutation) => string
    applyMutation: (database: string, structure: TableStructure, mutation: Mutation) => Promise<MutationResult>
    insertRows: (database: string, structure: TableStructure, columns: string[], rows: unknown[][],
        ignoreDuplicates: boolean) => Promise<number>
    previewRowChanges: (database: string, structure: TableStructure, keys: Array<Record<string, unknown>>,
        values: Record<string, unknown> | null) => string[]
    changeRows: (database: string, structure: TableStructure, keys: Array<Record<string, unknown>>,
        values: Record<string, unknown> | null) => Promise<number>
    previewFilteredChange: (database: string, structure: TableStructure, filters: Filter[],
        values: Record<string, unknown> | null) => string
    changeFilteredRows: (database: string, structure: TableStructure, filters: Filter[],
        values: Record<string, unknown> | null, expected: number) => Promise<number>
    planTables: (database: string, names: string[], action: TableAction, ignoreForeignKeys: boolean)
    => Promise<TablePlan>
    runTablePlan: (database: string, plan: TablePlan) => Promise<void>
    planAlter: (database: string, structure: TableStructure, change: AlterRequest) => Promise<AlterPlan>
    runAlter: (database: string, plan: AlterPlan) => Promise<void>
    planCreateTable: (database: string, request: CreateTableRequest) => Promise<AlterPlan>
    objectKinds: ObjectKind[]
    maintenanceActions: MaintenanceAction[]
    runMaintenance: (database: string, structure: TableStructure, action: MaintenanceAction)
    => Promise<MaintenanceResult>
    storageEngines: () => Promise<string[]>
    listObjects: (database: string) => Promise<ObjectList>
    planObjectChange: (database: string, objects: DbObject[], change: ObjectChange) => Promise<ObjectPlan>
    runObjectPlan: (database: string, plan: ObjectPlan) => Promise<void>
    diffSchemas: (from: string, to: string) => Promise<SchemaDiff>
    diffRows: (savedDatabase: string, currentDatabase: string, table: string, limit: number) => Promise<RowDiff>
    dropDatabaseSql: (database: string) => string
    dropDatabase: (database: string) => Promise<string>
    searchDatabase: (database: string, term: string, exact: boolean, timeoutSeconds: number)
    => Promise<SearchHit[]>
    previewReplace: (database: string, request: ReplaceRequest, timeoutSeconds: number) => Promise<ReplacePlan>
    runReplace: (database: string, request: ReplaceRequest, timeoutSeconds: number) => Promise<ReplacePlan>
    runBatch: (request: RunRequest, timeoutSeconds: number, rowLimit: number) => Promise<QueryResult[]>
    insertStatement: (table: string, columns: string[], values: unknown[]) => string
    exportRows: (database: string, structure: TableStructure, filters: Filter[], format: RowFormat) => Readable
    importCsv: (database: string, structure: TableStructure, input: AsyncIterable<Buffer | string>)
    => Promise<number>
    importSql: (database: string, input: Readable, onProgress: (progress: ImportProgress) => void)
    => Promise<ImportResult>
    dumpDatabase: (database: string, compression: Compression, options?: DumpOptions) => Readable
    anonymize: (database: string, rules: AnonymizeColumnRule[]) => Promise<AnonymizeResult>
    sampleColumns: (database: string, tables: Map<string, string[]>) => Promise<ColumnSamples>
    importAnonymized?: (
        database: string,
        input: Readable,
        onProgress: (progress: ImportProgress) => void,
        resolve: RuleResolver,
    ) => Promise<AnonymizedImport>
    advise: (request: AdviseRequest, timeoutSeconds: number, fullScanThreshold: number) => Promise<AdvisorReport>
    tryIndex: (database: string, indexSql: string) => Promise<TriedIndex>
    dropIndex: (database: string, table: string, indexName: string) => Promise<void>
    catalog: () => Promise<CatalogEntry[]>
    serverOverview: () => Promise<ServerOverview>
    serverVariables: () => Promise<ServerVariable[]>
    serverStatus: () => Promise<ServerStatus>
    processes: () => Promise<ServerProcess[]>
    killProcess: (id: number, connection: boolean) => Promise<void>
    users: () => Promise<DatabaseUser[]>
    changeUser: (change: UserChange, run: boolean) => Promise<string>
    states: StateDriver
    live: LiveWatcher
    slowLog: SlowLogWatcher
    close: () => Promise<void>
}
