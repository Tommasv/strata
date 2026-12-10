import type { AnonymizeReport } from './anonymize'
import { askConfirmation } from './confirm'

export type EngineKind = 'mariadb' | 'postgres' | 'sqlite'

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

export type Connection = {
    id: string
    label: string
    engine: EngineKind
    features: EngineFeatures
    host: string
    port: number
    via: string | null
    user: string
    mode: 'readOnly' | 'readWrite'
    environment: 'local' | 'staging' | 'production'
    writable: string[]
    color: string
    problem: string | null
    ai: boolean
}

export type AiContext = {
    text: string
    tables: string[]
    related: string[]
    planError: string | null
}

export type SignInProvider = {
    id: string
    label: string
    type: 'oidc' | 'github'
}

export type SessionInfo = {
    environment: 'local' | 'production'
    authRequired: boolean
    setupRequired: boolean
    user: string | null
    admin: boolean
    level: 'full' | 'enroll' | null
    providers: SignInProvider[]
}

export type SignInResult = {
    user?: string
    level?: 'full' | 'enroll'
    recoveryLeft?: number | null
    secondFactor?: {
        token: string
        totp: boolean
        passkey: boolean
    }
}

export type AccountInfo = {
    name: string
    email: string | null
    origin: 'file' | 'app'
    admin: boolean
    hasPassword: boolean
    level: 'full' | 'enroll'
    fresh: boolean
    requireSecondFactor: boolean
    totp: boolean
    recoveryLeft: number
    passkeys: Array<{
        id: string
        label: string
        createdAt: string
        lastUsedAt: string | null
        here: boolean
    }>
    identities: Array<{
        provider: string
        label: string
        subject: string
        email: string | null
        createdAt: string
    }>
    providers: SignInProvider[]
}

export type Role = 'read' | 'write'

export type ManagedUser = {
    name: string
    email: string | null
    admin: boolean
    access: Record<string, Role>
    origin: 'file' | 'app'
    hasPassword: boolean
    totp: boolean
    passkeys: number
    identities: Array<{
        provider: string
        email: string | null
    }>
}

export type ManagedProvider = SignInProvider & {
    issuer: string
    clientId: string
    secretSet: boolean
    scopes: string
    allowedDomains: string[]
    createUsers: boolean
    newUserAccess: Record<string, Role>
    origin: 'file' | 'app'
    problem: string | null
    callbackUrl: string
}

export type UsersView = {
    users: ManagedUser[]
    requireSecondFactor: boolean
    requireSecondFactorFixed: boolean
    providers: ManagedProvider[]
    callbackBase: string
    me: string | null
}

export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type GeneralSetting = {
    value: number
    fixed: boolean
    min: number
    max: number
}

export type SettingsConnection = {
    id: string
    label: string
    engine: EngineKind
    host: string
    port: number | null
    user: string
    database: string
    path: string
    mode: 'readOnly' | 'readWrite'
    environment: 'local' | 'staging' | 'production'
    writable: string[]
    color: string
    customColor: string
    ai: boolean
    aiFixed: boolean
    origin: 'file' | 'app' | 'shadowed'
    passwordSet: boolean
    problem: string | null
    ssh: {
        host: string
        port: number
        user: string
        hostKey: string | null
        keySet: boolean
        passphraseSet: boolean
    } | null
}

export type SettingsView = {
    general: Record<'queryTimeoutSeconds' | 'resultRowLimit' | 'keepAutoSnapshots' | 'fullScanThreshold'
        | 'instantRestoreMiB', GeneralSetting>
    ai: {
        fixed: boolean
        model: string
        effort: AiEffort
        keySet: boolean
        keyHint: string | null
        efforts: AiEffort[]
    }
    connections: SettingsConnection[]
}

export type ConnectionTest = {
    ok: boolean
    error: string | null
    hostKey: string | null
    databases: number | null
}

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
    dataType: string
    columnType: string
    nullable: boolean
    defaultValue: string | null
    key: string
    extra: string
    generated: boolean
    expression?: string
    collation: string | null
    comment: string
    options?: string[]
}

export type CheckConstraint = {
    name: string
    expression: string
}

export type Index = {
    name: string
    primary: boolean
    unique: boolean
    type: string
    columns: string[]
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

export type BinaryValue = {
    binary: true
    length: number
    hex: string
}

export type CellValue = string | number | boolean | null | BinaryValue

export type Row = Record<string, CellValue>

export type { Filter } from './filters'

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

export type HistoryEntry = {
    id: number
    sql: string
    createdAt: string
    durationMs: number
    rowCount: number | null
    error: string | null
    favorite: boolean
}

export type Suggestion = {
    table: string
    columns: string[]
    indexName: string
    sql: string
    estimatedBytes: number | null
    description: string
}

export type Finding = {
    rule: string
    severity: 'high' | 'medium' | 'low' | 'info'
    table: string | null
    title: string
    detail: string
    suggestion: Suggestion | null
    rewrite: string | null
    rewrittenSql: string | null
}

export type ExplainRow = {
    id: number | null
    selectType: string
    table: string | null
    type: string | null
    possibleKeys: string | null
    key: string | null
    rows: number | null
    extra: string
    actualRows: number | null
    access: 'table-scan' | 'index-scan' | 'lookup' | null
}

export type AdvisorReport = {
    headline: string | null
    explain: ExplainRow[]
    analyze: {
        durationMs: number
        resultRows: number
        examinedRows: number
    } | null
    findings: Finding[]
    parsed: boolean
}

export type Measurement = {
    durationMs: number
    runs: number
    resultRows: number
    examinedRows: number | null
}

export type RewriteCheck = {
    original: {
        durationMs: number
        rows: number
    }
    rewrite: {
        durationMs: number
        rows: number
    }
    same: boolean | null
    sameOrder: boolean | null
    difference: {
        query: 'original' | 'rewrite'
        columns: string[]
        values: unknown[]
    } | null
}

export type QueryMeasurement = {
    sql: string
    source: 'favorite' | 'history' | 'given'
    durationMs: number | null
    runs: number
    examinedRows: number | null
    resultRows: number | null
    plan: Array<{
        table: string
        access: 'table-scan' | 'index-scan' | 'lookup'
    }>
    error: string | null
}

export type QueryVerdict = 'broken' | 'slower' | 'plan' | 'faster' | 'fixed' | 'failing' | 'same'

export type CheckedQuery = {
    sql: string
    source: QueryMeasurement['source']
    before: QueryMeasurement
    after: QueryMeasurement
    verdict: QueryVerdict
    ratio: number | null
    planChanges: string[]
    advice: {
        headline: string | null
        title: string
        indexSql: string | null
    } | null
}

export type QueryCheckReport = {
    threshold: number
    minMs: number
    baselineAt: string
    checkedAt: string
    regressions: number
    queries: CheckedQuery[]
}

export type QueryCheck = {
    baseline: {
        createdAt: string
        queries: QueryMeasurement[]
    } | null
    report: QueryCheckReport | null
    candidates: Array<{
        sql: string
        source: QueryMeasurement['source']
    }>
    stateBefore: {
        id: string
        name: string
        createdAt: string
    } | null
}

export type Snapshot = {
    id: string
    name: string
    note: string
    kind: 'manual' | 'auto' | 'branch'
    sourceDatabase: string
    createdAt: string
    complete: boolean
    storageDatabase: string
    sizeBytes: number
    instant?: boolean
    suggestCleanup: boolean
    tables: Array<{
        name: string
    }>
}

export type Operation = {
    id: string
    kind: 'save' | 'restore' | 'duplicate' | 'anonymize'
    database: string
    state: 'running' | 'done' | 'failed' | 'rolled-back' | 'interrupted'
    step: string
    error: string | null
    createdAt: string
    snapshotId?: string | null
    detail?: Record<string, unknown>
    progress: {
        step: string
        table: string | null
        done: number
        total: number
    } | null
}

export type MigrationLog = {
    tool: string
    table: string
    migrations: Array<{
        name: string
        executedAt: string | null
    }>
    limited: boolean
}

export type SnapshotOverview = {
    snapshots: Snapshot[]
    branch: string | null
    databaseSizeBytes: number
    instantRestoreBytes: number
    totalSizeBytes: number
    operations: Operation[]
}

export type Session = {
    id: number
    user: string
    host: string
    command: string
    time: number
    state: string | null
}

export type SearchHit = {
    table: string
    columns: string[]
    primaryKey: string[]
    rows: Row[]
    limited: boolean
    error: string | null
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

export type Relations = {
    tables: Array<{
        name: string
        columns: string[]
        primaryKey: string[]
    }>
    foreignKeys: ForeignKey[]
}

export class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
        super(message)
    }
}

const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(path, {
        ...init,
        headers: {
            'x-strata': '1',
            ...(init.body !== undefined && ! (init.body instanceof Blob) ? {
                'content-type': 'application/json',
            } : {}),
            ...init.headers,
        },
    })
    const text = await response.text()
    const body = text === '' ? {} : JSON.parse(text) as Record<string, unknown>

    if (response.status === 401 && (body.signIn === true || body.setup === true)
        && window.location.pathname !== '/login') {
        window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`)
    }

    if (response.status === 403 && body.enroll === true && window.location.pathname !== '/account') {
        window.location.assign('/account')
    }

    if (! response.ok) {
        throw new ApiError(String(body.error ?? response.statusText), response.status, body)
    }

    return body as T
}

export const get = <T>(path: string): Promise<T> => request<T>(path)

export const post = <T>(path: string, payload: unknown = {}, headers: Record<string, string> = {}): Promise<T> =>
    request<T>(path, {
        method: 'POST',
        body: payload instanceof Blob ? payload : JSON.stringify(payload),
        headers,
    })

export const put = <T>(path: string, payload: unknown = {}): Promise<T> =>
    request<T>(path, {
        method: 'PUT',
        body: JSON.stringify(payload),
    })

export const remove = <T>(path: string): Promise<T> =>
    request<T>(path, {
        method: 'DELETE',
    })

export type Confirmation = {
    confirmed?: boolean
    confirmText?: string
}

export const withConfirmation = async <T>(work: (confirmation: Confirmation) => Promise<T>): Promise<T | null> => {
    try {
        return await work({})
    } catch (error) {
        if (! (error instanceof ApiError) || error.status !== 409 || error.body.confirmation === undefined) {
            throw error
        }

        const expected = typeof error.body.expected === 'string' ? error.body.expected : null
        const answer = await askConfirmation({
            title: expected === null ? 'Run this change?' : 'This cannot be undone easily',
            message: error.message,
            action: expected === null ? 'Run' : 'Run anyway',
            expected,
        })

        if (answer === null) {
            return null
        }

        return work(expected === null ? {
            confirmed: true,
        } : {
            confirmText: answer,
        })
    }
}

export const base = (connection: string, database: string): string =>
    `/api/c/${encodeURIComponent(connection)}/db/${encodeURIComponent(database)}`

export type ImportProgress = {
    bytes: number
    table: string | null
    tables: number
    anonymizing?: boolean
    step?: 'saving' | 'replacing'
}

export type ImportResult = {
    bytes: number
    tables: number
    durationMs: number
    anonymized?: AnonymizeReport
    stateSaved?: boolean
    stateError?: string | null
}

export type UploadOptions = {
    saveState: boolean
    anonymize?: boolean
    rulesFile?: File | null
    anonymizedState?: boolean
    onUpload: (loaded: number) => void
    onProgress: (progress: ImportProgress) => void
}

type UploadState = {
    id: string
    received: number
    chunkBytes: number
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, ms)
})

const maxAttempts = 8

export const uploadFile = async (file: File, onUpload: (loaded: number) => void): Promise<string> => {
    const upload = await post<UploadState>('/api/uploads', {
        name: file.name,
        size: file.size,
    })
    let offset = 0
    let failures = 0

    while (offset < file.size) {
        try {
            const state = await request<UploadState>(`/api/uploads/${upload.id}?offset=${offset}`, {
                method: 'PUT',
                body: file.slice(offset, offset + upload.chunkBytes),
                headers: {
                    'content-type': 'application/octet-stream',
                },
            })
            offset = state.received
            failures = 0
            onUpload(offset)
        } catch (failure) {
            if (failure instanceof ApiError && failure.status === 404) {
                throw failure
            }

            failures++

            if (failures >= maxAttempts) {
                throw new Error(`The upload stopped at ${Math.round(offset / file.size * 100)} %: `
                    + (failure as Error).message, {
                    cause: failure,
                })
            }

            await pause(Math.min(30000, 1000 * 2 ** failures))
            offset = (await get<UploadState>(`/api/uploads/${upload.id}`).catch(() => ({
                received: offset,
            }))).received
        }
    }

    return upload.id
}

type ImportState = ImportProgress & {
    state?: 'running' | 'done' | 'failed'
    result?: ImportResult
    error?: string
}

const waitForImport = async (importId: string, onProgress: (progress: ImportProgress) => void):
    Promise<ImportResult> => {
    let failures = 0

    for (;;) {
        await pause(700)
        const state = await get<ImportState>(`/api/imports/${importId}`).then((value) => {
            failures = 0

            return value
        }, (failure: Error) => {
            failures++

            if (failures >= maxAttempts) {
                throw failure
            }

            return null
        })

        if (state === null) {
            continue
        }

        if (state.state === 'done' && state.result !== undefined) {
            return state.result
        }

        if (state.state === 'failed') {
            throw new Error(state.error ?? 'The import failed')
        }

        if (state.state === undefined) {
            throw new Error('The server no longer runs this import; it may have restarted')
        }

        onProgress(state)
    }
}

export const uploadSql = async (
    connection: string,
    database: string,
    file: File,
    options: UploadOptions,
): Promise<ImportResult> => {
    const rulesId = options.anonymize === true && options.rulesFile
        ? (await post<{
            id: string
        }>('/api/anonymize-rules', {
            text: await options.rulesFile.text(),
        })).id
        : ''
    const uploadId = await uploadFile(file, options.onUpload)
    const { importId } = await request<{
        importId: string
    }>(`${base(connection, database)}/import`, {
        method: 'POST',
        headers: {
            'x-strata-confirm': database,
            'x-strata-import-id': crypto.randomUUID(),
            'x-strata-upload': uploadId,
            'x-strata-save-state': options.saveState ? '1' : '0',
            'x-strata-anonymize': options.anonymize ? '1' : '0',
            'x-strata-anonymize-rules': rulesId,
            'x-strata-anonymized-state': options.anonymize === true && options.anonymizedState === true ? '1' : '0',
        },
    })

    return waitForImport(importId, options.onProgress)
}

export type PullOptions = {
    source: string
    sourceDatabase: string
    saveState: boolean
    anonymize: boolean
    anonymizedState: boolean
    onProgress: (progress: ImportProgress) => void
}

export const pullDatabase = async (connection: string, database: string, options: PullOptions):
    Promise<ImportResult> => {
    const { importId } = await post<{
        importId: string
    }>(`${base(connection, database)}/pull`, {
        source: options.source,
        sourceDatabase: options.sourceDatabase,
        confirmText: database,
        saveState: options.saveState,
        anonymize: options.anonymize,
        anonymizedState: options.anonymizedState,
        importId: crypto.randomUUID(),
    })

    return waitForImport(importId, options.onProgress)
}

export const waitForOperation = (operationId: string, onProgress: (operation: Operation) => void):
    Promise<Operation> => new Promise((resolve) => {
    const timer = setInterval(async () => {
        const operation = await get<Operation>(`/api/operations/${operationId}`)
        onProgress(operation)

        if (operation.state !== 'running') {
            clearInterval(timer)
            resolve(operation)
        }
    }, 500)
})

export type SchemaDiff = {
    from: string
    to: string
    changes: Array<{
        table: string
        kind: 'added' | 'removed' | 'changed'
        details: string[]
    }>
    statements: string[]
    unchanged: number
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
    changed: Array<{
        key: Row
        saved: Row
        current: Row
        columns: string[]
    }>
    limit: number
}

export type LiveStatus = {
    active: boolean
    startedAt: string | null
    stopsAt: string | null
    queries: Array<{
        time: string
        thread: number
        database: string | null
        sql: string
    }>
    groups: Array<{
        pattern: string
        count: number
        sample: string
        database: string | null
        firstSeen: string
        lastSeen: string
        repeatedInBurst: boolean
    }>
    truncated: boolean
    exact: boolean
    description: string
    notice: string
}

export type CatalogEntry = {
    database: string
    table: string
    type: 'table' | 'view'
    rows: number
}

export type ServerOverview = {
    version: string
    uptimeSeconds: number
    databases: Array<{
        name: string
        sizeBytes: number
        lastChange: string | null
        states: number
        stateBytes: number
    }>
    stateBytes: number
    orphanStates: Array<{
        id: string
        name: string
        sourceDatabase: string
        sizeBytes: number
    }>
}

export type ReplacePlan = {
    columns: Array<{
        table: string
        column: string
        rows: number
        serialized: number
        changed: number | null
    }>
    statements: string[]
    errors: Array<{
        table: string
        error: string
    }>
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

export type ServerVariable = {
    name: string
    value: string
    category: string | null
    description: string | null
    source: string | null
    defaultValue: string | null
    changed: boolean | null
}

export type StatusMetric = {
    key: string
    label: string
    value: number | null
    kind: 'count' | 'bytes' | 'percent' | 'seconds' | 'rate'
    detail: string | null
    warning: boolean
}

export type ServerStatus = {
    metrics: StatusMetric[]
    values: Array<{
        name: string
        value: string
        group: string | null
    }>
}

export const draftKey = (connection: string, database: string): string => `strata:draft:${connection}:${database}`

export const incomingDraftKey = (connection: string, database: string): string =>
    `strata:incoming:${connection}:${database}`

export const setDraft = (connection: string, database: string, sql: string): void => {
    try {
        window.localStorage.setItem(incomingDraftKey(connection, database), sql)
    } catch {
        return
    }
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
    startNotice: string | null
}

export type SlowLogFile = {
    format: 'mariadb' | 'postgres' | null
    total: number
    groups: SlowGroup[]
}

export type GrantLevel = 'read' | 'write' | 'full'

export type DatabaseUser = {
    name: string
    host: string | null
    login: boolean
    superuser: boolean
    attributes: string[]
    own: boolean
    databases: Array<{
        database: string
        level: GrantLevel | 'owner' | 'custom'
        privileges: string[]
    }>
    grants: string[]
}
