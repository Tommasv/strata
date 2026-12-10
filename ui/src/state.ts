import { reactive } from 'vue'
import {
    get,
    post,
    put,
    type Connection,
    type DatabaseSummary,
    type EngineFeatures,
    type EngineKind,
    type SessionInfo,
} from './api'
import { emptyLayout, type SidebarLayout } from './sidebarLayout'

export const state = reactive<{
    session: SessionInfo | null
    connections: Connection[]
    connectionsLoaded: boolean
    databases: Record<string, DatabaseSummary[]>
    sidebars: Record<string, SidebarLayout>
    sidebarError: string | null
    error: string | null
}>({
    session: null,
    connections: [],
    connectionsLoaded: false,
    databases: {},
    sidebars: {},
    sidebarError: null,
    error: null,
})

export const loadSession = async (): Promise<void> => {
    state.session = await get<SessionInfo>('/api/session')
}

export const signOut = async (): Promise<void> => {
    await post('/api/logout')
    window.location.assign('/login')
}

export const loadConnections = async (): Promise<void> => {
    state.connections = await get<Connection[]>('/api/connections')
    state.connectionsLoaded = true
}

export const loadDatabases = async (connection: string): Promise<void> => {
    try {
        state.databases[connection] = await get<DatabaseSummary[]>(`/api/c/${encodeURIComponent(connection)}/databases`)
        state.error = null
    } catch (error) {
        state.error = (error as Error).message
    }
}

const sidebarPath = (connection: string): string => `/api/c/${encodeURIComponent(connection)}/sidebar`
const sidebarSaves: Record<string, number> = {}

export const sidebarOf = (connection: string): SidebarLayout => state.sidebars[connection] ?? emptyLayout()

export const loadSidebar = async (connection: string): Promise<void> => {
    try {
        state.sidebars[connection] = await get<SidebarLayout>(sidebarPath(connection))
        state.sidebarError = null
    } catch (error) {
        state.sidebarError = `The sidebar layout could not be loaded: ${(error as Error).message}`
    }
}

export const saveSidebar = async (connection: string, layout: SidebarLayout): Promise<void> => {
    const previous = sidebarOf(connection)
    const save = (sidebarSaves[connection] ?? 0) + 1
    sidebarSaves[connection] = save
    state.sidebars[connection] = layout

    try {
        const saved = await put<SidebarLayout>(sidebarPath(connection), {
            pinned: layout.pinned,
            groups: layout.groups,
            sort: layout.sort,
            order: layout.order,
        })

        if (sidebarSaves[connection] === save) {
            state.sidebars[connection] = {
                ...saved,
                opened: sidebarOf(connection).opened,
            }
        }

        state.sidebarError = null
    } catch (error) {
        if (sidebarSaves[connection] === save) {
            state.sidebars[connection] = previous
        }

        state.sidebarError = `The change was not saved: ${(error as Error).message}`
    }
}

export const markOpened = async (connection: string, database: string): Promise<void> => {
    try {
        const result = await post<{
            opened: Record<string, string>
        }>(`/api/c/${encodeURIComponent(connection)}/db/${encodeURIComponent(database)}/opened`)
        state.sidebars[connection] = {
            ...sidebarOf(connection),
            opened: result.opened,
        }
    } catch {
        return
    }
}

const mariadbFeatures: EngineFeatures = {
    schemas: false,
    collations: true,
    structureEditing: true,
    liveQueries: true,
    schemaCompare: true,
    rowCompare: true,
    duplicate: true,
    rename: true,
    anonymize: true,
    ignoreForeignKeys: true,
    slowQueries: true,
    processes: true,
    users: true,
}

export const featuresOf = (connection: string): EngineFeatures =>
    state.connections.find((item) => item.id === connection)?.features ?? mariadbFeatures

const engineLabels: Record<EngineKind, string> = {
    mariadb: 'MariaDB',
    postgres: 'PostgreSQL',
    sqlite: 'SQLite',
}

export const isKnownConnection = (connection: string): boolean =>
    state.connections.some((item) => item.id === connection)

export const engineOf = (connection: string): EngineKind =>
    state.connections.find((item) => item.id === connection)?.engine ?? 'mariadb'

export const engineLabel = (connection: string): string => engineLabels[engineOf(connection)]

export const connectionAddress = (connection: Connection): string => {
    if (connection.engine === 'sqlite') {
        return connection.host
    }

    const address = `${connection.user}@${connection.host}:${connection.port}`

    return connection.via === null ? address : `${address} via ${connection.via}`
}

export const databaseInfo = (connection: string, database: string): DatabaseSummary | null =>
    state.databases[connection]?.find((item) => item.name === database) ?? null
