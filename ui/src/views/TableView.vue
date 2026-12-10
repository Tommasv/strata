<script setup lang="ts">
import {
    ArrowLeft,
    ArrowRight,
    ChevronDown,
    Check,
    ClipboardCopy,
    Code2,
    Copy,
    CircleAlert,
    Columns3,
    Dices,
    Download,
    Eraser,
    Filter as FilterIcon,
    GripVertical,
    KeyRound,
    Link2,
    Network,
    Pencil,
    PenLine,
    Plus,
    Rows3,
    ShieldCheck,
    Table2,
    Trash2,
    Undo2,
    X,
} from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
    base,
    get,
    post,
    put,
    remove,
    setDraft,
    waitForOperation,
    type CellValue,
    type Column,
    type Relations,
    type Filter,
    type ForeignKey,
    type Row,
    type RowsPage,
    type TableStructure,
    type TableSummary,
} from '../api'
import { useColumnLayout } from '../columnLayout'
import { placeColumn } from '../columnOrder'
import { columnSpecOf, movable } from '../columnSpec'
import CellValueView from '../components/CellValue.vue'
import DatePicker from '../components/DatePicker.vue'
import CellFilterMenu from '../components/CellFilterMenu.vue'
import ColumnFilterPanel from '../components/ColumnFilterPanel.vue'
import ColumnsMenu from '../components/ColumnsMenu.vue'
import ViewsMenu from '../components/ViewsMenu.vue'
import FloatingPanel, { type Anchor } from '../components/FloatingPanel.vue'
import DangerDialog from '../components/DangerDialog.vue'
import GenerateDialog from '../components/GenerateDialog.vue'
import RelationGraph from '../components/RelationGraph.vue'
import RowField from '../components/RowField.vue'
import StructureDialog, { type StructureChange, type StructureMode } from '../components/StructureDialog.vue'
import TableOperations from '../components/TableOperations.vue'
import { askConfirmation } from '../confirm'
import { dateKindOf } from '../dateInput'
import {
    booleanValues,
    fieldKindOf,
    isDatabaseFunction,
    labelColumnOf,
    type FileDraft,
    type Suggestion,
} from '../fieldKind'
import {
    cellFilterValue,
    conditionSql,
    describeFilter,
    filterKindOf,
    filterText,
    operatorLabels,
    parseFilterText,
    quoteName,
    resolvePresets,
    whereSql,
    type FilterKind,
} from '../filters'
import { foreignLabels } from '../foreignLabels'
import { bytes, cell, count } from '../format'
import { formatRows, type CopyFormat } from '../rowCopy'
import { engineOf, featuresOf, loadDatabases, state } from '../state'
import {
    emptyState,
    sameState,
    shareQuery,
    stateFromQuery,
    stateQuery,
    viewIdFromQuery,
    type SavedView,
    type ViewState,
} from '../tableViews'

const props = defineProps<{
    writable: boolean
}>()

type Reference = {
    table: string
    columns: string[]
    count: number
    limited: boolean
    inferred: boolean
}

const route = useRoute()
const router = useRouter()
const connection = String(route.params.connection)
const database = String(route.params.database)
const table = String(route.params.table)
const root = `${base(connection, database)}/tables/${encodeURIComponent(table)}`
const tab = ref<'data' | 'structure' | 'relations'>('data')
const structure = ref<TableStructure | null>(null)
const page = ref<RowsPage | null>(null)
const filters = ref<Filter[]>([])
const sort = ref<string | null>(null)
const direction = ref<'asc' | 'desc'>('asc')
const cursors = ref<Array<unknown[] | null>>([null])
const offset = ref(0)
const limit = ref(100)
const exactCount = ref<number | null>(null)
const error = ref<string | null>(null)
const selected = ref<Row | null>(null)
const selectedIndex = ref<number | null>(null)
const mode = ref<'view' | 'edit' | 'insert'>('view')
const draft = ref<Record<string, string | null>>({})
const draftFunctions = ref<Record<string, string>>({})
const draftFiles = ref<Record<string, FileDraft>>({})
const afterSave = ref<'close' | 'another' | 'next'>('close')
const suggestions = ref<Record<string, Suggestion[]>>({})
const references = ref<Reference[]>([])
const busy = ref(false)

const editableColumns = computed(() => structure.value?.columns.filter((column) => ! column.generated) ?? [])
const canEdit = computed(() => props.writable && (structure.value?.primaryKey.length ?? 0) > 0
    && structure.value?.table.type === 'table')
const foreignKeyByColumn = computed(() => {
    const result = new Map<string, ForeignKey>()

    for (const key of structure.value?.foreignKeys ?? []) {
        if (key.columns.length === 1) {
            result.set(key.columns[0], key)
        }
    }

    return result
})
const pageNumber = computed(() => cursors.value.length > 1
    ? cursors.value.length
    : Math.floor(offset.value / limit.value) + 1)
const exportUrl = (format: string) => `${root}/export?format=${format}&filters=${encodeURIComponent(
    JSON.stringify(filters.value.filter((filter) => filter.column !== '')),
)}`

const checked = ref(new Set<number>())
const allChecked = computed(() => (page.value?.rows.length ?? 0) > 0
    && checked.value.size === page.value?.rows.length)
const loadedFilters = ref<Filter[]>([])
const allMatching = ref(false)
const matchingCount = ref<number | null>(null)
const morePages = computed(() => page.value !== null
    && (page.value.hasMore || offset.value > 0 || cursors.value.length > 1))
const selectedCount = computed(() => allMatching.value ? matchingCount.value : checked.value.size)
const rowsLabel = (total: number | null): string => total === null
    ? 'all matching rows'
    : `${count(total)} ${total === 1 ? 'row' : 'rows'}`
const rowDeletion = ref<{
    keys: Array<Record<string, CellValue>>
    matching: boolean
    count: number | null
    statements: string[] | null
    busy: boolean
    error: string | null
} | null>(null)

const selectAllMatching = async () => {
    allMatching.value = true
    matchingCount.value = null

    try {
        matchingCount.value = (await post<{
            count: number
        }>(`${root}/count`, {
            filters: loadedFilters.value,
        })).count
    } catch (failure) {
        allMatching.value = false
        showToast({
            tone: 'error',
            message: `Counting the matching rows failed: ${(failure as Error).message}`,
            sql: null,
            undo: null,
        })
    }
}

const matchingMessage = (verb: string, nothing: string): string => (loadedFilters.value.length === 0
    ? `There are no filters: every row of the table is ${verb}`
    : `Every row matching the current filters is ${verb}`)
    + ` in one transaction. If the number of matching rows has changed by then, nothing is ${nothing}.`

const cascadedTables = computed(() => [...new Set((structure.value?.referencedBy ?? [])
    .filter((key) => ! key.inferred && key.onDelete.toUpperCase() === 'CASCADE').map((key) => key.table))])
const cascadeNote = computed(() => cascadedTables.value.length === 0
    ? ''
    : ` Rows of ${cascadedTables.value.join(', ')} that reference them are deleted too (ON DELETE CASCADE).`)

const clearSelection = () => {
    checked.value = new Set()
    allMatching.value = false
}

const matchingRequest = (action: 'update' | 'delete', values: Record<string, unknown> | null = null) => ({
    action,
    filters: loadedFilters.value,
    ...values === null ? {} : {
        values,
    },
})

const toggleRow = (index: number) => {
    allMatching.value = false
    const next = new Set(checked.value)

    if (next.has(index)) {
        next.delete(index)
    } else {
        next.add(index)
    }

    checked.value = next
}

const toggleAllRows = () => {
    allMatching.value = false
    checked.value = allChecked.value ? new Set() : new Set((page.value?.rows ?? []).map((_, index) => index))
}

const statementPreview = (statements: string[] | null | undefined): string | null => {
    if (statements === null || statements === undefined) {
        return null
    }

    const head = statements.slice(0, 12).map((statement) => `${statement};`).join('\n')

    return statements.length > 12 ? `${head}\n… and ${statements.length - 12} more` : head
}

const shownStatements = computed(() => statementPreview(rowDeletion.value?.statements))

const pageColumns = computed(() => page.value?.columns ?? [])
const layout = useColumnLayout(`strata:columns:${connection}/${database}/${table}`, pageColumns)
const columns = layout.visible
const copyMenu = ref(false)
const copyFormats: Array<{
    format: CopyFormat
    label: string
}> = [
    {
        format: 'tsv',
        label: 'Tab-separated (for spreadsheets)',
    },
    {
        format: 'csv',
        label: 'CSV',
    },
    {
        format: 'json',
        label: 'JSON',
    },
    {
        format: 'sql',
        label: 'INSERT statements',
    },
]

const checkedRows = (): Row[] => [...checked.value].sort((a, b) => a - b)
    .map((index) => (page.value as RowsPage).rows[index])

const copyWithSelection = (text: string) => {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    grid.value?.focus({
        preventScroll: true,
    })

    if (! copied) {
        throw new Error('the browser does not allow it')
    }
}

const copyText = async (text: string, message: string) => {
    try {
        try {
            await navigator.clipboard.writeText(text)
        } catch {
            copyWithSelection(text)
        }

        showToast({
            tone: 'success',
            message,
            sql: null,
            undo: null,
        })
    } catch (failure) {
        showToast({
            tone: 'error',
            message: `Copying failed: ${(failure as Error).message}`,
            sql: null,
            undo: null,
        })
    }
}

const copyRows = async (format: CopyFormat) => {
    copyMenu.value = false
    const rows = checkedRows()
    const label = copyFormats.find((item) => item.format === format)?.label ?? format
    await copyText(formatRows(rows, columns.value, format, table, engine.value),
        `Copied ${rows.length} ${rows.length === 1 ? 'row' : 'rows'} as ${label}`)
}

const generating = ref(false)
const canGenerate = computed(() => props.writable && structure.value?.table.type === 'table')

const onGenerated = async (inserted: number, requested: number) => {
    generating.value = false
    await load()
    showToast({
        tone: 'success',
        message: inserted === requested
            ? `Inserted ${inserted} generated ${inserted === 1 ? 'row' : 'rows'}`
            : `Inserted ${inserted} of ${requested} generated rows; the rest would duplicate a key`,
        sql: null,
        undo: null,
    })
}

const bulk = ref<{
    column: string
    value: string
    isNull: boolean
    matching: boolean
    count: number | null
    statements: string[] | null
    busy: boolean
    error: string | null
} | null>(null)
const bulkColumns = computed(() => editableColumns.value
    .filter((column) => ! (structure.value?.primaryKey ?? []).includes(column.name)))
const bulkNullable = computed(() => bulkColumns.value.find((column) => column.name === bulk.value?.column)
    ?.nullable === true)
const bulkCode = computed(() => statementPreview(bulk.value?.statements))
let bulkTimer: ReturnType<typeof setTimeout> | null = null

const bulkValues = () => ({
    [bulk.value?.column ?? '']: bulk.value?.isNull === true ? null : bulk.value?.value ?? '',
})

const bulkRequest = () => ({
    keys: checkedRows().map((row) => keyOf(row)),
    values: bulkValues(),
})

const previewBulk = () => {
    if (bulkTimer !== null) {
        clearTimeout(bulkTimer)
    }

    bulkTimer = setTimeout(async () => {
        const current = bulk.value

        if (current === null) {
            return
        }

        try {
            if (current.matching) {
                const preview = await post<{
                    sql: string
                    count: number
                }>(`${root}/change-matching`, {
                    ...matchingRequest('update', bulkValues()),
                    preview: true,
                })
                current.statements = [preview.sql]
                current.count = preview.count
            } else {
                const preview = await post<{
                    statements: string[]
                }>(`${root}/update-rows`, {
                    ...bulkRequest(),
                    preview: true,
                })
                current.statements = preview.statements
            }

            current.error = null
        } catch (failure) {
            current.error = (failure as Error).message
        }
    }, 200)
}

const askBulkUpdate = () => {
    const first = bulkColumns.value[0]

    if (first === undefined) {
        return
    }

    bulk.value = {
        column: first.name,
        value: '',
        isNull: false,
        matching: allMatching.value,
        count: allMatching.value ? matchingCount.value : checked.value.size,
        statements: null,
        busy: false,
        error: null,
    }
}

watch(() => bulk.value === null ? null : `${bulk.value.column}\u0000${bulk.value.value}\u0000${bulk.value.isNull}`,
    (value) => {
        if (value !== null) {
            previewBulk()
        }
    })

const confirmBulk = async (typed: string) => {
    const current = bulk.value

    if (current === null) {
        return
    }

    current.busy = true
    current.error = null

    try {
        const updated = current.matching
            ? (await post<{
                changed: number
            }>(`${root}/change-matching`, {
                ...matchingRequest('update', bulkValues()),
                expected: current.count,
                confirmText: typed,
            })).changed
            : (await post<{
                updated: number
            }>(`${root}/update-rows`, {
                ...bulkRequest(),
                confirmed: true,
            })).updated
        bulk.value = null
        closeDetail()
        exactCount.value = null
        await load()
        showToast({
            tone: 'success',
            message: `Updated ${current.column} in ${rowsLabel(updated)}`,
            sql: null,
            undo: null,
        })
    } catch (failure) {
        current.error = (failure as Error).message
        current.busy = false
    }
}

const cursor = ref<{
    index: number
    column: string
} | null>(null)
const grid = ref<HTMLElement | null>(null)

const isCursor = (index: number, column: string): boolean =>
    cursor.value?.index === index && cursor.value.column === column

const placeCursor = (index: number, column: string) => {
    cursor.value = {
        index,
        column,
    }
}

const moveCursor = async (rowDelta: number, columnDelta: number) => {
    const rows = page.value?.rows.length ?? 0
    const visible = columns.value

    if (rows === 0 || visible.length === 0) {
        return
    }

    const current = cursor.value ?? {
        index: 0,
        column: visible[0],
    }
    const columnIndex = Math.max(0, visible.indexOf(current.column))
    cursor.value = {
        index: Math.min(rows - 1, Math.max(0, current.index + rowDelta)),
        column: visible[Math.min(visible.length - 1, Math.max(0, columnIndex + columnDelta))],
    }
    await nextTick()
    grid.value?.querySelector('td.cursor')?.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
    })
}

const onGridKey = async (event: KeyboardEvent) => {
    if (event.target !== grid.value || editingCell.value !== null || page.value === null) {
        return
    }

    const moves: Record<string, [number, number]> = {
        ArrowUp: [-1, 0],
        ArrowDown: [1, 0],
        ArrowLeft: [0, -1],
        ArrowRight: [0, 1],
    }
    const move = moves[event.key]

    if (move !== undefined) {
        event.preventDefault()
        await moveCursor(move[0], move[1])

        return
    }

    const current = cursor.value

    if (current === null) {
        return
    }

    const row = page.value.rows[current.index]

    if ((event.metaKey || event.ctrlKey) && event.key === 'c') {
        if ((window.getSelection()?.toString() ?? '') !== '') {
            return
        }

        event.preventDefault()

        if (checked.value.size > 0) {
            await copyRows('tsv')
        } else {
            const value = row[current.column]
            await copyText(value === null ? '' : typeof value === 'object' ? `0x${value.hex}` : String(value),
                `Copied ${current.column}`)
        }

        return
    }

    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault()
        const target = grid.value?.querySelector<HTMLElement>('td.cursor')

        if (target !== null && target !== undefined) {
            openCellMenu(current.index, current.column, anchorOf(target))
        }

        return
    }

    if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault()

        if (canEdit.value) {
            await startCellEdit(current.index, current.column)
        } else {
            await select(row, current.index)
        }
    } else if (event.key === ' ') {
        event.preventDefault()
        toggleRow(current.index)
    } else if (event.key === 'Escape') {
        cursor.value = null
    }
}

const askDeleteRows = async () => {
    const matching = allMatching.value
    const keys = matching
        ? []
        : [...checked.value].sort((a, b) => a - b).map((index) => keyOf((page.value as RowsPage).rows[index]))
    rowDeletion.value = {
        keys,
        matching,
        count: matching ? matchingCount.value : keys.length,
        statements: null,
        busy: false,
        error: null,
    }

    try {
        if (matching) {
            const preview = await post<{
                sql: string
                count: number
            }>(`${root}/change-matching`, {
                ...matchingRequest('delete'),
                preview: true,
            })

            if (rowDeletion.value !== null) {
                rowDeletion.value.statements = [preview.sql]
                rowDeletion.value.count = preview.count
            }

            return
        }

        const preview = await post<{
            statements: string[]
        }>(`${root}/delete-rows`, {
            keys,
            preview: true,
        })

        if (rowDeletion.value !== null) {
            rowDeletion.value.statements = preview.statements
        }
    } catch (failure) {
        if (rowDeletion.value !== null) {
            rowDeletion.value.error = (failure as Error).message
        }
    }
}

const confirmDeleteRows = async (typed: string) => {
    const current = rowDeletion.value

    if (current === null) {
        return
    }

    current.busy = true
    current.error = null

    try {
        const deleted = current.matching
            ? (await post<{
                changed: number
            }>(`${root}/change-matching`, {
                ...matchingRequest('delete'),
                expected: current.count,
                confirmText: typed,
            })).changed
            : (await post<{
                deleted: number
            }>(`${root}/delete-rows`, {
                keys: current.keys,
                confirmed: true,
            })).deleted
        rowDeletion.value = null
        closeDetail()
        exactCount.value = null
        await load()
        showToast({
            tone: 'success',
            message: `Deleted ${rowsLabel(deleted)}`,
            sql: null,
            undo: null,
        })
    } catch (failure) {
        current.error = (failure as Error).message
        current.busy = false
    }
}

const load = async () => {
    busy.value = true
    error.value = null
    clearSelection()
    loadedFilters.value = JSON.parse(JSON.stringify(filters.value.filter((filter) => filter.column !== ''))) as
        Filter[]

    try {
        page.value = await post<RowsPage>(`${root}/rows`, {
            filters: loadedFilters.value,
            sort: sort.value,
            direction: direction.value,
            limit: limit.value,
            offset: offset.value,
            after: cursors.value.at(-1) ?? null,
        })
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        busy.value = false
    }
}

const reset = async () => {
    cursors.value = [null]
    offset.value = 0
    exactCount.value = null
    await load()
}

const next = async () => {
    if (page.value?.nextCursor) {
        cursors.value.push(page.value.nextCursor)
    } else {
        offset.value += limit.value
    }

    await load()
}

const previous = async () => {
    if (cursors.value.length > 1) {
        cursors.value.pop()
    } else {
        offset.value = Math.max(0, offset.value - limit.value)
    }

    await load()
}

const resizing = ref<string | null>(null)
const dragged = ref<string | null>(null)
const dropTarget = ref<{
    column: string
    after: boolean
} | null>(null)
let resizedAt = 0

const columnStyle = (column: string) => {
    const width = layout.widths.value[column]

    return width === undefined
        ? undefined
        : {
            width: `${width}px`,
            minWidth: `${width}px`,
            maxWidth: `${width}px`,
        }
}

const startResize = (event: MouseEvent, column: string) => {
    const header = (event.currentTarget as HTMLElement).parentElement

    if (header === null) {
        return
    }

    const startX = event.clientX
    const startWidth = header.getBoundingClientRect().width
    const onMove = (move: MouseEvent) => layout.resize(column, startWidth + move.clientX - startX)
    const onUp = () => {
        resizing.value = null
        resizedAt = Date.now()
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
    }

    resizing.value = column
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
}

const onHeaderDragStart = (event: DragEvent, column: string) => {
    if (resizing.value !== null || event.dataTransfer === null) {
        event.preventDefault()

        return
    }

    dragged.value = column
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', column)
}

const onHeaderDragOver = (event: DragEvent, column: string) => {
    if (dragged.value === null) {
        return
    }

    event.preventDefault()

    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const after = event.clientX > bounds.left + bounds.width / 2

    dropTarget.value = dragged.value === column
        ? null
        : {
            column,
            after,
        }
}

const onHeaderDrop = (event: DragEvent) => {
    event.preventDefault()

    if (dragged.value !== null && dropTarget.value !== null) {
        layout.place(dragged.value, dropTarget.value.column, dropTarget.value.after)
    }

    endHeaderDrag()
}

const endHeaderDrag = () => {
    dragged.value = null
    dropTarget.value = null
}

const dropClass = (column: string) => dropTarget.value?.column === column
    ? dropTarget.value.after ? 'drop-after' : 'drop-before'
    : undefined

const onHeaderClick = (column: string) => {
    if (resizing.value !== null || Date.now() - resizedAt < 250) {
        return
    }

    void sortBy(column)
}

const sortBy = async (column: string) => {
    if (sort.value === column) {
        direction.value = direction.value === 'asc' ? 'desc' : 'asc'
    } else {
        sort.value = column
        direction.value = 'asc'
    }

    await syncSortQuery()
    await reset()
}

type Popup = {
    kind: 'column'
    column: string
    anchor: Anchor
    draft: Filter | null
} | {
    kind: 'cell'
    index: number
    column: string
    anchor: Anchor
} | {
    kind: 'picker'
    anchor: Anchor
}

const readFlag = (key: string): boolean => {
    try {
        return window.localStorage.getItem(key) === '1'
    } catch {
        return false
    }
}

const filterRowKey = 'strata:filter-row'
const filterRow = ref(readFlag(filterRowKey))
const whereOpen = ref(false)
const whereDraft = ref('')
const filterLabels = ref<Record<string, Record<string, string>>>({})
const popup = ref<Popup | null>(null)
const popupSerial = ref(0)
const pickerTerm = ref('')
const rowDrafts = ref<Record<string, string>>({})

const kindOf = (column: string): FilterKind => {
    const definition = columnDefinition(column)

    return definition === null ? 'other' : filterKindOf(definition, foreignKeyByColumn.value.has(column))
}

const columnFilter = (column: string): Filter | null => filters.value.find((filter) => filter.column === column)
    ?? null

const chips = computed(() => filters.value.map((filter, index) => ({
    index,
    filter,
    ...describeFilter(filter, filterLabels.value[filter.column]),
})))

const generatedWhere = computed(() => whereSql(filters.value, engine.value))

const pickerColumns = computed(() => (structure.value?.columns ?? [])
    .filter((column) => column.name.toLowerCase().includes(pickerTerm.value.trim().toLowerCase())))

const anchorOf = (element: HTMLElement): Anchor => {
    const rect = element.getBoundingClientRect()

    return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    }
}

const pointAnchor = (x: number, y: number): Anchor => ({
    left: x,
    top: y,
    right: x,
    bottom: y,
})

const commitFilters = async (next: Filter[], message: string | null) => {
    const previous = filters.value
    const serialized = JSON.stringify(next)

    if (serialized === JSON.stringify(previous)) {
        return
    }

    await router.replace({
        query: stateQuery({
            filters: next,
            sort: sort.value,
            direction: direction.value,
        }, viewIdFromQuery(route.query)),
    })

    if (message !== null) {
        showToast({
            tone: 'success',
            message,
            sql: null,
            undo: () => commitFilters(previous, null),
        })
    }
}

const setColumnFilter = async (column: string, filter: Filter | null, labels: Record<string, string> = {}) => {
    popup.value = null
    filterLabels.value = {
        ...filterLabels.value,
        [column]: {
            ...filterLabels.value[column],
            ...labels,
        },
    }
    const next = filters.value.filter((item) => item.column !== column)
    const removed = next.length < filters.value.length

    if (filter === null && ! removed) {
        return
    }

    await commitFilters(filter === null ? next : [...next, filter],
        filter === null ? `Filter on ${column} removed` : `Filtered by ${column}`)
}

const removeFilter = async (index: number) => {
    const filter = filters.value[index]
    await commitFilters(filters.value.filter((_, position) => position !== index),
        `Filter on ${filter.column} removed`)
}

const clearFilters = async () => {
    whereOpen.value = false
    await commitFilters([], 'All filters cleared')
}

const openPopup = (next: Popup) => {
    popupSerial.value++
    popup.value = next
}

const openColumnPanel = (column: string, element: HTMLElement, draft: Filter | null = null) => {
    if (popup.value?.kind === 'column' && popup.value.column === column && draft === null) {
        popup.value = null

        return
    }

    openPopup({
        kind: 'column',
        column,
        anchor: anchorOf(element),
        draft,
    })
}

const openCellMenu = (index: number, column: string, anchor: Anchor) => {
    if (editingCell.value !== null) {
        return
    }

    placeCursor(index, column)
    openPopup({
        kind: 'cell',
        index,
        column,
        anchor,
    })
}

const openPicker = (element: HTMLElement) => {
    pickerTerm.value = ''
    openPopup({
        kind: 'picker',
        anchor: anchorOf(element),
    })
}

const pickColumn = (column: string) => {
    if (popup.value?.kind === 'picker') {
        openPopup({
            kind: 'column',
            column,
            anchor: popup.value.anchor,
            draft: null,
        })
    }
}

let pressTimer: ReturnType<typeof setTimeout> | null = null

const startPress = (index: number, column: string, event: TouchEvent) => {
    const touch = event.touches[0]
    cancelPress()
    pressTimer = setTimeout(() => openCellMenu(index, column, pointAnchor(touch.clientX, touch.clientY)), 500)
}

const cancelPress = () => {
    if (pressTimer !== null) {
        clearTimeout(pressTimer)
        pressTimer = null
    }
}

const sortColumn = async (column: string, order: 'asc' | 'desc') => {
    popup.value = null
    sort.value = column
    direction.value = order
    await syncSortQuery()
    await reset()
}

const hideColumn = (column: string) => {
    popup.value = null
    layout.toggle(column)
}

const popupCell = computed(() => {
    const current = popup.value

    if (current?.kind !== 'cell' || page.value === null) {
        return null
    }

    const definition = columnDefinition(current.column)
    const value = page.value.rows[current.index]?.[current.column] ?? null
    const key = cellFilterValue(value)

    return {
        ...current,
        value,
        kind: kindOf(current.column),
        nullable: definition?.nullable ?? false,
        withTime: /time/i.test(definition?.dataType ?? ''),
        label: key === null ? null : filterLabels.value[current.column]?.[key] ?? null,
    }
})

const copyCellValue = async () => {
    const current = popupCell.value
    popup.value = null

    if (current !== null) {
        const value = current.value
        await copyText(value === null ? '' : typeof value === 'object' ? `0x${value.hex}` : String(value),
            `Copied ${current.column}`)
    }
}

const copyCellCondition = async () => {
    const current = popupCell.value
    popup.value = null

    if (current !== null) {
        const value = cellFilterValue(current.value)
        await copyText(conditionSql(value === null
            ? {
                column: current.column,
                operator: 'null',
            }
            : {
                column: current.column,
                operator: 'eq',
                value,
            }, engine.value), 'Copied the condition')
    }
}

const followCell = () => {
    const current = popupCell.value
    popup.value = null

    if (current !== null) {
        followColumn(current.column, current.value)
    }
}

const editPopupCell = async () => {
    const current = popupCell.value
    popup.value = null

    if (current !== null) {
        await editCell(current.index, current.column)
    }
}

const filterContaining = (value: string) => {
    const current = popupCell.value

    if (current === null) {
        return
    }

    const header = [...grid.value?.querySelectorAll<HTMLElement>('th[data-column]') ?? []]
        .find((item) => item.dataset.column === current.column)
    openPopup({
        kind: 'column',
        column: current.column,
        anchor: header === undefined ? current.anchor : anchorOf(header),
        draft: {
            column: current.column,
            operator: 'contains',
            value,
        },
    })
}

const openHeaderMenu = (column: string, event: MouseEvent) => {
    const header = (event.currentTarget as HTMLElement).closest('th')

    if (header !== null) {
        openColumnPanel(column, header)
    }
}

const onCellContext = (index: number, column: string, event: MouseEvent) =>
    openCellMenu(index, column, pointAnchor(event.clientX, event.clientY))

const rowPlaceholder = (column: string): string => kindOf(column) === 'number' ? '>100, 10..50' : 'contains…'

const setRowDraft = (column: string, event: Event) => {
    rowDrafts.value = {
        ...rowDrafts.value,
        [column]: (event.target as HTMLInputElement).value,
    }
}

const rowButtonText = (column: string): string => {
    const chip = chips.value.find((item) => item.filter.column === column)

    if (chip === undefined) {
        return 'Any'
    }

    return chip.value === '' ? chip.operator : chip.value
}

const rowValue = (column: string): string => {
    const filter = columnFilter(column)

    return rowDrafts.value[column] ?? (filter === null ? '' : filterText(filter))
}

const rowHint = (column: string): string | null => {
    const draft = rowDrafts.value[column]

    if (draft === undefined) {
        return null
    }

    const parsed = parseFilterText(column, draft, kindOf(column))

    return parsed === null ? null : operatorLabels[parsed.operator]
}

const commitRow = async (column: string) => {
    const draft = rowDrafts.value[column]

    if (draft === undefined) {
        return
    }

    rowDrafts.value = Object.fromEntries(Object.entries(rowDrafts.value).filter(([name]) => name !== column))
    await setColumnFilter(column, parseFilterText(column, draft, kindOf(column)))
}

const toggleFilterRow = () => {
    filterRow.value = ! filterRow.value

    try {
        window.localStorage.setItem(filterRowKey, filterRow.value ? '1' : '0')
    } catch {
        return
    }
}

const toggleWhere = () => {
    whereOpen.value = ! whereOpen.value
    whereDraft.value = generatedWhere.value
}

const tableSql = (): string => {
    const summary = structure.value?.table

    if (summary !== undefined && summary.schema !== null && summary.name.startsWith(`${summary.schema}.`)) {
        return `${quoteName(summary.schema, engine.value)}.${quoteName(summary.name.slice(summary.schema.length + 1),
            engine.value)}`
    }

    return quoteName(table, engine.value)
}

const openWhereInQuery = async () => {
    const condition = whereDraft.value.trim()
    setDraft(connection, database, `SELECT *\nFROM ${tableSql()}${condition === '' ? '' : `\nWHERE ${condition}`};`)
    await router.push(`/c/${connection}/db/${database}/query`)
}

const loadFilterLabels = async () => {
    await Promise.all(filters.value.map(async (filter) => {
        const key = foreignKeyByColumn.value.get(filter.column)

        if (key === undefined || ! ['in', 'notIn'].includes(filter.operator) || filter.value === undefined) {
            return
        }

        const known = filterLabels.value[filter.column] ?? {}
        const values = (Array.isArray(filter.value) ? filter.value : filter.value.split(','))
            .filter((value) => ! (value in known))

        if (values.length === 0) {
            return
        }

        const labels = await foreignLabels(connection, key, values).catch(() => ({}))
        filterLabels.value = {
            ...filterLabels.value,
            [filter.column]: {
                ...filterLabels.value[filter.column],
                ...labels,
            },
        }
    }))
}

const filtersFromRoute = (value: unknown): Filter[] => typeof value === 'string'
    ? resolvePresets(JSON.parse(value) as Filter[], new Date())
    : []

const viewsRoot = `${root}/views`
const views = ref<SavedView[]>([])
const viewBusy = ref(false)
const activeView = computed(() => views.value.find((view) => view.id === viewIdFromQuery(route.query)) ?? null)
const currentState = computed((): ViewState => ({
    filters: stateFromQuery(route.query, []).filters,
    sort: sort.value,
    direction: direction.value,
    hidden: layout.hidden.value.filter((column) => structure.value?.columns.some((item) => item.name === column)),
}))
const viewModified = computed(() => activeView.value !== null
    && ! sameState(activeView.value.state, currentState.value))

const syncSortQuery = async () => {
    await router.replace({
        query: stateQuery({
            ...currentState.value,
            sort: sort.value,
            direction: direction.value,
        }, viewIdFromQuery(route.query)),
    })
}

const loadViews = async () => {
    try {
        views.value = await get<SavedView[]>(viewsRoot)
    } catch {
        views.value = []
    }
}

const applyView = async (view: SavedView | null) => {
    const state = view === null ? emptyState() : view.state
    const filtersChanged = JSON.stringify(state.filters) !== JSON.stringify(currentState.value.filters)
    sort.value = state.sort
    direction.value = state.direction
    layout.hidden.value = state.hidden
    whereOpen.value = false
    await router.replace({
        query: stateQuery(state, view?.id ?? null),
    })

    if (! filtersChanged) {
        await reset()
    }
}

const viewAction = async (work: () => Promise<SavedView | null>, message: string) => {
    viewBusy.value = true

    try {
        const saved = await work()
        await loadViews()

        if (saved !== null && viewIdFromQuery(route.query) !== saved.id) {
            await router.replace({
                query: stateQuery(currentState.value, saved.id),
            })
        }

        showToast({
            tone: 'success',
            message,
            sql: null,
            undo: null,
        })
    } catch (failure) {
        showToast({
            tone: 'error',
            message: (failure as Error).message,
            sql: null,
            undo: null,
        })
    } finally {
        viewBusy.value = false
    }
}

const saveViewAs = (name: string, shared: boolean) => viewAction(() => post<SavedView>(viewsRoot, {
    name,
    shared,
    state: currentState.value,
}), `View ${name} saved`)

const updateView = (view: SavedView) => viewAction(() => put<SavedView>(`${viewsRoot}/${view.id}`, {
    state: currentState.value,
}), `View ${view.name} updated`)

const renameView = (view: SavedView, name: string) => viewAction(async () => {
    await put<SavedView>(`${viewsRoot}/${view.id}`, {
        name,
    })

    return null
}, `View renamed to ${name}`)

const shareView = (view: SavedView, shared: boolean) => viewAction(async () => {
    await put<SavedView>(`${viewsRoot}/${view.id}`, {
        shared,
    })

    return null
}, shared ? `View ${view.name} is shared` : `View ${view.name} is private again`)

const removeView = async (view: SavedView) => {
    const answer = await askConfirmation({
        title: `Delete the view ${view.name}?`,
        message: view.shared
            ? 'The view is shared, so it disappears for everyone. The data stays as it is.'
            : 'Only the saved view is deleted. The data stays as it is.',
        action: 'Delete view',
    })

    if (answer === null) {
        return
    }

    await viewAction(async () => {
        await remove(`${viewsRoot}/${view.id}`)

        if (activeView.value?.id === view.id) {
            await router.replace({
                query: stateQuery(currentState.value, null),
            })
        }

        return null
    }, `View ${view.name} deleted`)
}

const copyViewLink = async () => {
    const link = router.resolve({
        path: route.path,
        query: shareQuery(currentState.value, activeView.value?.id ?? null),
    })
    await copyText(new URL(link.href, window.location.href).href, 'Link copied')
}

const countExact = async () => {
    exactCount.value = (await post<{
        count: number
    }>(`${root}/count`, {
        filters: filters.value.filter((filter) => filter.column !== ''),
    })).count
}

const editableValue = (value: CellValue): string | null => {
    if (value === null) {
        return null
    }

    return typeof value === 'object' ? null : String(value)
}

const select = async (row: Row, index: number) => {
    selected.value = row
    selectedIndex.value = index
    mode.value = 'view'
    references.value = []

    if ((structure.value?.referencedBy.length ?? 0) > 0) {
        references.value = await post<Reference[]>(`${root}/references`, {
            row,
        })
    }
}

const suggestionLimit = 500
const suggestionLabelLength = 80

const loadSuggestions = async () => {
    const loaded: Record<string, Suggestion[]> = {}

    await Promise.all([...foreignKeyByColumn.value.entries()].map(async ([column, key]) => {
        const target = `${base(connection, key.referencedDatabase)}/tables/${encodeURIComponent(key.referencedTable)}`
        const keyColumn = key.referencedColumns[0]
        const referenced = await get<TableStructure>(target).catch(() => null)

        if (referenced === null) {
            return
        }

        const label = labelColumnOf(referenced.columns, keyColumn)
        const rows = await post<RowsPage>(`${target}/rows`, {
            sort: keyColumn,
            direction: 'asc',
            limit: suggestionLimit,
        }).catch(() => null)

        loaded[column] = (rows?.rows ?? []).filter((row) => row[keyColumn] !== null).map((row) => ({
            value: String(row[keyColumn]),
            label: label === null || row[label] === null ? '' : String(row[label]).slice(0, suggestionLabelLength),
        }))
    }))
    suggestions.value = loaded
}

const startEdit = () => {
    if (selected.value === null) {
        return
    }

    const values: Record<string, string | null> = {}

    for (const column of editableColumns.value) {
        const value = selected.value[column.name]
        values[column.name] = typeof value === 'object' && value !== null ? '' : editableValue(value)
    }

    draft.value = values
    draftFunctions.value = {}
    draftFiles.value = {}
    afterSave.value = afterSave.value === 'another' ? 'close' : afterSave.value
    mode.value = 'edit'
    void loadSuggestions()
}

const startInsert = (keep: Record<string, string | null> = {}) => {
    const values: Record<string, string | null> = {}

    for (const column of editableColumns.value) {
        values[column.name] = column.name in keep ? keep[column.name] : column.nullable ? null : ''
    }

    draft.value = values
    draftFunctions.value = Object.fromEntries(Object.entries(draftFunctions.value)
        .filter(([name]) => name in keep))
    draftFiles.value = {}
    afterSave.value = afterSave.value === 'next' ? 'close' : afterSave.value
    closeDetail()
    mode.value = 'insert'
    void loadSuggestions()
}

const keyOf = (row: Row): Record<string, CellValue> => Object.fromEntries((structure.value?.primaryKey ?? [])
    .map((column) => [column, row[column]]))

const changedValues = (): Record<string, string | null> => {
    if (mode.value === 'insert' || selected.value === null) {
        return Object.fromEntries(Object.entries(draft.value).filter(([name, value]) => {
            const column = editableColumns.value.find((item) => item.name === name)

            return ! (value === '' && (column?.extra.includes('auto_increment') || column?.extra.startsWith('identity')
                || column?.defaultValue !== null))
        }))
    }

    const original = selected.value

    return Object.fromEntries(Object.entries(draft.value).filter(([name, value]) =>
        typeof original[name] !== 'object' || original[name] === null
            ? editableValue(original[name]) !== value
            : value === null))
}

type SavedValue = string | null | {
    base64: string
}

const withFunctions = async (values: Record<string, string | null>): Promise<{
    values: Record<string, SavedValue>
    functions: Record<string, string>
}> => {
    const result: Record<string, SavedValue> = {
        ...values,
    }
    const functions: Record<string, string> = {}

    for (const [name, valueFunction] of Object.entries(draftFunctions.value)) {
        const value = draft.value[name]

        if (valueFunction === '' || value === null || value === undefined) {
            continue
        }

        if (isDatabaseFunction(valueFunction)) {
            functions[name] = valueFunction
            delete result[name]

            continue
        }

        result[name] = (await post<{
            value: string
        }>('/api/value-function', {
            function: valueFunction,
            value,
        })).value
    }

    for (const [name, file] of Object.entries(draftFiles.value)) {
        if (draft.value[name] !== null) {
            result[name] = {
                base64: file.base64,
            }
        }
    }

    return {
        values: result,
        functions,
    }
}

const isGenerated = (name: string): boolean => {
    const column = editableColumns.value.find((item) => item.name === name)

    return column?.extra.includes('auto_increment') === true || column?.extra.startsWith('identity') === true
}

const copiedValues = (): Record<string, string | null> => Object.fromEntries(Object.entries(draft.value)
    .filter(([name, value]) => ! isGenerated(name)
        && ! (typeof selected.value?.[name] === 'object' && selected.value[name] !== null && value === '')))

const storedBytes = (name: string): number | null => {
    const value = selected.value?.[name]

    return mode.value === 'edit' && typeof value === 'object' && value !== null ? value.length : null
}

const setFile = (name: string, file: FileDraft | null) => {
    if (file === null) {
        delete draftFiles.value[name]

        return
    }

    draftFiles.value[name] = file
}

const continueAfterSave = async (action: 'insert' | 'update', index: number | null) => {
    if (afterSave.value === 'another' && action === 'insert') {
        const keep = Object.fromEntries(editableColumns.value
            .filter((column) => ! isGenerated(column.name) && fieldKindOf(column) !== 'binary')
            .map((column) => [column.name, draft.value[column.name] ?? null]))
        await load()
        startInsert(keep)

        return
    }

    closeDetail()
    await load()
    const rows = page.value?.rows ?? []

    if (afterSave.value === 'next' && index !== null && index + 1 < rows.length) {
        await select(rows[index + 1], index + 1)
        startEdit()
    }
}

const mutate = async (action: 'insert' | 'update' | 'delete', asCopy = false) => {
    try {
        const index = selectedIndex.value
        const saved = action === 'delete'
            ? {
                values: {},
                functions: {},
            }
            : await withFunctions(asCopy ? copiedValues() : changedValues())
        const payload = {
            action,
            key: selected.value === null || asCopy ? {} : keyOf(selected.value),
            ...saved,
        }

        if (action === 'update' && Object.keys(payload.values).length + Object.keys(payload.functions).length === 0) {
            mode.value = 'view'

            return
        }

        const preview = await post<{
            sql: string
        }>(`${root}/mutate`, {
            ...payload,
            preview: true,
        })

        const titles = {
            insert: 'Insert this row?',
            update: 'Update this row?',
            delete: 'Delete this row?',
        }
        const answer = await askConfirmation({
            title: titles[action],
            message: `The statement runs in ${database} in one transaction.`,
            code: preview.sql,
            action: action === 'delete' ? 'Delete row' : 'Run',
        })

        if (answer === null) {
            return
        }

        await post(`${root}/mutate`, payload)

        if (action === 'delete') {
            closeDetail()
            await load()

            return
        }

        await continueAfterSave(action, index)
    } catch (failure) {
        error.value = (failure as Error).message
    }
}

const followForeignKey = (key: ForeignKey, value: CellValue) => router.push({
    path: `/c/${connection}/db/${key.referencedDatabase}/t/${key.referencedTable}`,
    query: {
        filters: JSON.stringify([
            {
                column: key.referencedColumns[0],
                operator: 'eq',
                value: String(value),
            },
        ]),
    },
})

const followColumn = (column: string, value: CellValue) => {
    const key = foreignKeyByColumn.value.get(column)

    if (key !== undefined) {
        void followForeignKey(key, value)
    }
}

const followReference = (reference: Reference) => {
    if (selected.value === null || structure.value === null) {
        return
    }

    const key = structure.value.referencedBy.find((item) => item.table === reference.table
        && item.columns.join() === reference.columns.join())

    if (key === undefined) {
        return
    }

    const row = selected.value

    void router.push({
        path: `/c/${connection}/db/${database}/t/${reference.table}`,
        query: {
            filters: JSON.stringify(key.columns.map((column, index) => ({
                column,
                operator: 'eq',
                value: String(row[key.referencedColumns[index]]),
            }))),
        },
    })
}

const cellClass = (value: CellValue) => ({
    'cell-null': value === null,
    'cell-binary': typeof value === 'object' && value !== null,
})

const closeDetail = () => {
    selected.value = null
    selectedIndex.value = null
    mode.value = 'view'
}

const cancelEdit = () => {
    if (mode.value === 'insert') {
        closeDetail()

        return
    }

    mode.value = 'view'
}

const saveBeforeAlter = ref(true)
const altering = ref<string | null>(null)
const structureMode = ref<StructureMode | null>(null)
const structureColumn = ref<Column | null>(null)
const allTables = ref<TableSummary[]>([])
const engine = computed(() => engineOf(connection))
const postgres = computed(() => engine.value === 'postgres')
const canAlter = computed(() => props.writable && structure.value?.table.type === 'table'
    && featuresOf(connection).structureEditing)

type Preview = {
    x: number
    y: number
    table: string
    column: string
    value: CellValue
    row: Row | null
    loading: boolean
}

const preview = ref<Preview | null>(null)
const previewCache = new Map<string, Row | null>()
let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewHideTimer: ReturnType<typeof setTimeout> | null = null
const previewFields = computed(() => Object.entries(preview.value?.row ?? {}))

const keepPreview = () => {
    if (previewHideTimer !== null) {
        clearTimeout(previewHideTimer)
        previewHideTimer = null
    }
}

const showPreview = (event: MouseEvent, column: string, value: CellValue) => {
    const key = foreignKeyByColumn.value.get(column)

    if (key === undefined || value === null) {
        return
    }

    const cacheKey = `${key.referencedDatabase}.${key.referencedTable}.${key.referencedColumns[0]}=${String(value)}`
    const anchor = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const below = anchor.bottom + 340 < window.innerHeight
    const position = {
        x: Math.max(8, Math.min(anchor.left, window.innerWidth - 348)),
        y: below ? anchor.bottom + 2 : Math.max(8, anchor.top - 342),
    }

    keepPreview()

    if (previewTimer !== null) {
        clearTimeout(previewTimer)
    }

    previewTimer = setTimeout(async () => {
        preview.value = {
            ...position,
            table: key.referencedTable,
            column,
            value,
            row: previewCache.get(cacheKey) ?? null,
            loading: ! previewCache.has(cacheKey),
        }

        if (previewCache.has(cacheKey)) {
            return
        }

        const page = await post<RowsPage>(`${base(connection, key.referencedDatabase)}/tables/`
            + `${encodeURIComponent(key.referencedTable)}/rows`, {
            filters: [
                {
                    column: key.referencedColumns[0],
                    operator: 'eq',
                    value: String(value),
                },
            ],
            limit: 1,
        }).catch(() => null)
        previewCache.set(cacheKey, page?.rows[0] ?? null)

        if (preview.value !== null && preview.value.table === key.referencedTable) {
            preview.value = {
                ...preview.value,
                row: page?.rows[0] ?? null,
                loading: false,
            }
        }
    }, 300)
}

const closePreview = () => {
    keepPreview()

    if (previewTimer !== null) {
        clearTimeout(previewTimer)
    }

    preview.value = null
}

const hidePreview = () => {
    if (previewTimer !== null) {
        clearTimeout(previewTimer)
    }

    keepPreview()
    previewHideTimer = setTimeout(closePreview, 250)
}

const openPreview = () => {
    if (preview.value !== null) {
        const { column, value } = preview.value
        closePreview()
        followColumn(column, value)
    }
}

const reloadStructure = async () => {
    structure.value = await get<TableStructure>(root)
}

const saveStateFirst = async (label: string) => {
    if (! saveBeforeAlter.value) {
        return
    }

    altering.value = 'Saving the current state…'
    const response = await post<{
        operationId: string
    }>(`${base(connection, database)}/snapshots`, {
        name: `Before ${label} on ${table}`,
    })
    const result = await waitForOperation(response.operationId, () => undefined)

    if (result.state !== 'done') {
        throw new Error(`Saving the state failed: ${result.error ?? result.state}`)
    }
}

const runChange = async (change: StructureChange, confirmation: Record<string, unknown>) => {
    await saveStateFirst(change.operation.replace(/([A-Z])/g, ' $1').toLowerCase())
    altering.value = 'Applying the change…'
    await post(`${root}/alter`, {
        change,
        ...confirmation,
    })
}

const simpleChange = async (change: StructureChange) => {
    error.value = null

    try {
        const plan = await post<{
            sql: string
        }>(`${root}/alter`, {
            change,
            preview: true,
        })
        const answer = await askConfirmation({
            title: 'Change the table structure?',
            message: saveBeforeAlter.value ? 'A state of the database is saved first, so you can go back.' : '',
            code: plan.sql,
            action: 'Run',
        })

        if (answer === null) {
            return
        }

        await runChange(change, {
            confirmed: true,
        })
        await reloadStructure()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        altering.value = null
    }
}

const destructive = async (change: StructureChange, title: string) => {
    error.value = null

    try {
        const plan = await post<{
            sql: string
        }>(`${root}/alter`, {
            change,
            preview: true,
        })
        const answer = await askConfirmation({
            title,
            message: `This removes data from ${table}.`
                + (saveBeforeAlter.value ? ' A state of the database is saved first, so you can go back.' : ''),
            code: plan.sql,
            action: 'Run anyway',
            expected: table,
        })

        if (answer === null) {
            return
        }

        await runChange(change, {
            confirmText: answer,
        })

        if (change.operation === 'dropTable') {
            await router.push(`/c/${connection}/db/${database}`)

            return
        }

        await reloadStructure()
        await reset()
    } catch (failure) {
        error.value = (failure as Error).message
    } finally {
        altering.value = null
    }
}

const dropColumn = (name: string) => destructive({
    operation: 'dropColumn',
    column: name,
}, `Drop column ${name}?`)

const dropIndex = (name: string) => destructive({
    operation: 'dropIndex',
    name,
}, `Drop index ${name}?`)

const renaming = ref<string | null>(null)

const renameTable = () => {
    copying.value = null
    renaming.value = table
}

const renamedTo = (name: string): string => {
    const schema = structure.value?.table.schema ?? null

    if (! postgres.value || schema === null) {
        return name
    }

    if (name.startsWith('public.')) {
        return name.slice('public.'.length)
    }

    return schema === 'public' || name.includes('.') ? name : `${schema}.${name}`
}

const confirmRename = async () => {
    const name = renaming.value?.trim() ?? ''

    if (name === '' || name === table) {
        renaming.value = null

        return
    }

    await simpleChange({
        operation: 'renameTable',
        name,
    })

    if (error.value === null) {
        await router.push(`/c/${connection}/db/${database}/t/${renamedTo(name)}`)
    }

    renaming.value = null
}

const copying = ref<{
    name: string
    withData: boolean
    database: string
} | null>(null)
const copyDatabases = computed(() => engine.value === 'mariadb'
    ? (state.databases[connection] ?? []).map((item) => item.name)
    : [])

const startCopy = async () => {
    renaming.value = null
    copying.value = {
        name: `${table}_copy`,
        withData: true,
        database,
    }

    if (engine.value === 'mariadb' && state.databases[connection] === undefined) {
        await loadDatabases(connection)
    }
}

watch(() => copying.value?.database, (next, previous) => {
    if (copying.value === null || next === undefined || previous === undefined) {
        return
    }

    if (next !== database && copying.value.name === `${table}_copy`) {
        copying.value.name = table
    } else if (next === database && copying.value.name === table) {
        copying.value.name = `${table}_copy`
    }
})

const confirmCopy = async () => {
    const target = copying.value
    const name = target?.name.trim() ?? ''

    if (target === null || name === '' || (name === table && target.database === database)) {
        copying.value = null

        return
    }

    const elsewhere = target.database !== database

    await simpleChange({
        operation: 'copyTable',
        name,
        withData: target.withData,
        ...elsewhere
            ? {
                database: target.database,
            }
            : {},
    })

    if (error.value === null) {
        await router.push(elsewhere
            ? `/c/${connection}/db/${target.database}/t/${name}`
            : `/c/${connection}/db/${database}/t/${renamedTo(name)}`)
    }

    copying.value = null
}

const canReorder = computed(() => canAlter.value && ! postgres.value)
const movingColumn = ref<string | null>(null)
const columnDrop = ref<{
    column: string
    after: boolean
} | null>(null)

const onColumnDragStart = (event: DragEvent, column: Column) => {
    if (! movable(column) || event.dataTransfer === null) {
        event.preventDefault()

        return
    }

    movingColumn.value = column.name
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', column.name)
}

const onColumnDragOver = (event: DragEvent, column: string) => {
    if (movingColumn.value === null) {
        return
    }

    event.preventDefault()

    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()

    columnDrop.value = movingColumn.value === column
        ? null
        : {
            column,
            after: event.clientY > bounds.top + bounds.height / 2,
        }
}

const endColumnDrag = () => {
    movingColumn.value = null
    columnDrop.value = null
}

const onColumnDrop = async (event: DragEvent) => {
    event.preventDefault()

    const moving = movingColumn.value
    const drop = columnDrop.value
    const current = structure.value

    endColumnDrag()

    if (moving === null || drop === null || current === null) {
        return
    }

    const names = current.columns.map((column) => column.name)
    const next = placeColumn(names, moving, drop.column, drop.after)
    const column = current.columns.find((item) => item.name === moving)
    const position = next.indexOf(moving)

    if (column === undefined || next.every((name, index) => names[index] === name)) {
        return
    }

    await simpleChange({
        operation: 'modifyColumn',
        original: moving,
        column: columnSpecOf(column, position === 0 ? '' : next[position - 1]),
    })
}

const columnDropClass = (column: string) => columnDrop.value?.column === column
    ? columnDrop.value.after ? 'drop-below' : 'drop-above'
    : undefined

const openStructure = async (
    mode: StructureMode,
    column: Column | null,
) => {
    if (mode === 'addForeignKey' && allTables.value.length === 0) {
        allTables.value = (await get<TableSummary[]>(`${base(connection, database)}/tables`))
            .filter((item) => item.type === 'table')
    }

    structureColumn.value = column
    structureMode.value = mode
}

const submitStructure = async (change: StructureChange) => {
    structureMode.value = null
    await simpleChange(change)
}

type EditingCell = {
    index: number
    column: string
    value: string | null
    original: CellValue
}

type Toast = {
    tone: 'success' | 'error'
    message: string
    sql: string | null
    undo: (() => Promise<void>) | null
}

const editingCell = ref<EditingCell | null>(null)
const savingCell = ref<string | null>(null)
const flashCell = ref<string | null>(null)
const cellError = ref<{
    key: string
    message: string
} | null>(null)
const toast = ref<Toast | null>(null)
let toastTimer: ReturnType<typeof setTimeout> | null = null

const relationData = ref<Relations | null>(null)

const openRelations = async () => {
    tab.value = 'relations'

    if (relationData.value === null) {
        relationData.value = await get<Relations>(`${base(connection, database)}/relations`)
    }
}

const openTable = (name: string) => router.push(`/c/${connection}/db/${database}/t/${name}`)
const relationKeys = computed(() => (relationData.value?.foreignKeys ?? [])
    .filter((key) => key.referencedDatabase === database))
const focusRelations = (name: string) => router.push({
    path: `/c/${connection}/db/${database}/relations`,
    query: {
        table: name,
    },
})

const referenceLabel = (key: ForeignKey): string => `${key.referencedDatabase === database ? ''
    : `${key.referencedDatabase}.`}${key.referencedTable}.${key.referencedColumns.join(', ')}`

const actionClass = (action: string): string => {
    if (action === 'CASCADE') {
        return 'warning'
    }

    return action === 'SET NULL' ? 'info' : ''
}

let selectTimer: ReturnType<typeof setTimeout> | null = null

const scheduleSelect = (row: Row, index: number) => {
    if (selectTimer !== null) {
        clearTimeout(selectTimer)
    }

    selectTimer = setTimeout(() => {
        selectTimer = null
        void select(row, index)
    }, 220)
}

const editCell = async (index: number, column: string) => {
    if (selectTimer !== null) {
        clearTimeout(selectTimer)
        selectTimer = null
    }

    await startCellEdit(index, column)
}

const numericTypes = new Set([
    'tinyint',
    'smallint',
    'mediumint',
    'int',
    'bigint',
    'decimal',
    'float',
    'double',
])

const cellClasses = (index: number, column: string, value: CellValue) => [
    cellClass(value),
    cellState(index, column),
    {
        num: isNumeric(column),
    },
]

const isNumeric = (column: string): boolean => numericTypes.has(columnDefinition(column)?.dataType ?? '')
    && ! foreignKeyByColumn.value.has(column)

const cellKey = (index: number, column: string): string => `${index}:${column}`

const columnDefinition = (column: string): Column | null =>
    structure.value?.columns.find((item) => item.name === column) ?? null

const cellTitle = (index: number, column: string): string | undefined =>
    cellError.value?.key === cellKey(index, column) ? cellError.value.message : undefined

const isEditing = (index: number, column: string): boolean =>
    editingCell.value?.index === index && editingCell.value.column === column

const cellState = (index: number, column: string) => ({
    editing: isEditing(index, column),
    saving: savingCell.value === cellKey(index, column),
    flash: flashCell.value === cellKey(index, column),
    failed: cellError.value?.key === cellKey(index, column),
})

const showToast = (value: Toast) => {
    if (toastTimer !== null) {
        clearTimeout(toastTimer)
    }

    toast.value = value
    scheduleToastClose()
}

const scheduleToastClose = () => {
    if (toastTimer !== null) {
        clearTimeout(toastTimer)
    }

    toastTimer = setTimeout(() => {
        toast.value = null
    }, toast.value?.undo === null ? 6000 : 15000)
}

const holdToast = () => {
    if (toastTimer !== null) {
        clearTimeout(toastTimer)
    }
}

const startCellEdit = async (index: number, column: string) => {
    const definition = columnDefinition(column)
    const row = page.value?.rows[index]

    if (! canEdit.value || definition === null || definition.generated || row === undefined) {
        return
    }

    const value = row[column]

    if (typeof value === 'object' && value !== null) {
        return
    }

    cellError.value = null
    editingCell.value = {
        index,
        column,
        value: value === null ? null : String(value),
        original: value,
    }
    await nextTick()
    const input = document.querySelector<HTMLInputElement | HTMLSelectElement>('.cell-input')
    input?.focus()

    if (input instanceof HTMLInputElement) {
        input.select()
    }
}

const nextEditableColumn = (column: string): string | null => {
    const visible = columns.value
    const start = visible.indexOf(column)

    return visible.slice(start + 1).find((name) => {
        const definition = columnDefinition(name)

        return definition !== null && ! definition.generated
    }) ?? null
}

const writeCell = async (index: number, column: string, value: string | null, original: CellValue) => {
    const row = page.value?.rows[index]

    if (row === undefined) {
        return null
    }

    const result = await post<{
        sql: string
    }>(`${root}/mutate`, {
        action: 'update',
        key: keyOf(row),
        values: {
            [column]: value,
        },
        expected: {
            [column]: original,
        },
    })
    row[column] = value

    return result.sql
}

const commitCellEdit = async (moveNext: boolean) => {
    const cell = editingCell.value

    if (cell === null) {
        return
    }

    editingCell.value = null
    const original = cell.original === null ? null : String(cell.original)
    const next = moveNext ? nextEditableColumn(cell.column) : null

    if (cell.value !== original) {
        const key = cellKey(cell.index, cell.column)
        savingCell.value = key

        try {
            const sql = await writeCell(cell.index, cell.column, cell.value, cell.original)
            flashCell.value = key
            setTimeout(() => {
                if (flashCell.value === key) {
                    flashCell.value = null
                }
            }, 1200)
            showToast({
                tone: 'success',
                message: `Saved ${cell.column}`,
                sql,
                undo: async () => {
                    await writeCell(cell.index, cell.column, cell.original === null ? null : String(cell.original),
                        cell.value)
                    toast.value = null
                    showToast({
                        tone: 'success',
                        message: `Reverted ${cell.column}`,
                        sql: null,
                        undo: null,
                    })
                },
            })
        } catch (failure) {
            cellError.value = {
                key,
                message: (failure as Error).message,
            }
            showToast({
                tone: 'error',
                message: (failure as Error).message,
                sql: null,
                undo: null,
            })

            return
        } finally {
            savingCell.value = null
        }
    }

    if (next !== null) {
        await startCellEdit(cell.index, next)
    }
}

const onCellKey = async (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
        event.preventDefault()
        await commitCellEdit(false)
    } else if (event.key === 'Escape') {
        event.preventDefault()
        editingCell.value = null
    } else if (event.key === 'Tab') {
        event.preventDefault()
        await commitCellEdit(true)
    }
}

const cellChoices = (column: string): string[] | null => {
    const definition = columnDefinition(column)

    if (definition === null) {
        return null
    }

    const kind = fieldKindOf(definition)

    if (kind === 'enum') {
        return definition.options ?? null
    }

    return kind === 'boolean' ? booleanValues(postgres.value) : null
}

const chooseCellValue = async (event: Event) => {
    if (editingCell.value === null) {
        return
    }

    editingCell.value.value = (event.target as HTMLSelectElement).value
    await commitCellEdit(false)
}

const cellDateType = (column: string): string | null => {
    const dataType = columnDefinition(column)?.dataType ?? ''

    return dateKindOf(dataType) === null ? null : dataType
}

const pickCellDate = (value: string) => {
    if (editingCell.value === null) {
        return
    }

    editingCell.value.value = value
    document.querySelector<HTMLInputElement>('.cell-input')?.focus()
}

const setCellNull = async () => {
    if (editingCell.value === null) {
        return
    }

    editingCell.value.value = null
    await commitCellEdit(false)
}

const runUndo = async () => {
    const undo = toast.value?.undo

    if (undo === null || undo === undefined) {
        return
    }

    try {
        await undo()
    } catch (failure) {
        showToast({
            tone: 'error',
            message: (failure as Error).message,
            sql: null,
            undo: null,
        })
    }
}

watch(editingCell, async (value) => {
    if (value !== null) {
        placeCursor(value.index, value.column)
    } else if (cursor.value !== null) {
        await nextTick()
        grid.value?.focus({
            preventScroll: true,
        })
    }
})

watch(page, () => {
    cursor.value = null
})

watch(() => route.query.filters, async (value) => {
    filters.value = filtersFromRoute(value)
    rowDrafts.value = {}
    whereDraft.value = generatedWhere.value
    await reset()
})

watch([filters, foreignKeyByColumn], () => {
    void loadFilterLabels()
})

onMounted(async () => {
    try {
        filters.value = filtersFromRoute(route.query.filters)
        const loaded = await get<TableStructure>(root)
        const names = loaded.columns.map((column) => column.name)
        const linked = stateFromQuery(route.query, names)
        structure.value = loaded
        sort.value = linked.sort
        direction.value = linked.direction

        if (linked.hidden !== null) {
            layout.hidden.value = linked.hidden
            await router.replace({
                query: stateQuery(linked, viewIdFromQuery(route.query)),
            })
        }

        await Promise.all([load(), loadViews()])
        const bare = route.query.filters === undefined && route.query.sort === undefined && linked.hidden === null

        if (activeView.value !== null && bare) {
            await applyView(activeView.value)
        }
    } catch (failure) {
        error.value = (failure as Error).message
    }
})
</script>

<template>
    <div class="page">
        <div class="head">
            <RouterLink :to="`/c/${connection}/db/${database}`" class="btn ghost icon-only" title="All tables">
                <ArrowLeft class="icon" />
            </RouterLink>
            <span class="head-icon"><Table2 class="icon" /></span>
            <div class="head-text">
                <h2>{{ table }}</h2>
                <span v-if="structure" class="muted small">
                    {{ structure.table.type }} · ~{{ count(structure.table.estimatedRows) }} rows ·
                    {{ bytes(structure.table.sizeBytes) }} · {{ structure.columns.length }} columns
                </span>
            </div>
            <span class="spacer" />
            <div class="segmented">
                <button
                    :class="{ active: tab === 'data' }"
                    @click="tab = 'data'"
                >
                    <Table2 class="icon-sm" />Data
                </button>
                <button :class="{ active: tab === 'relations' }" @click="openRelations">
                    <Network class="icon-sm" />Relations
                    <span
                        v-if="structure"
                        class="badge"
                    >
                        {{ structure.foreignKeys.length + structure.referencedBy.length }}
                    </span>
                </button>
                <button :class="{ active: tab === 'structure' }" @click="tab = 'structure'">
                    <Columns3 class="icon-sm" />Structure
                </button>
            </div>
        </div>
        <div v-if="error" class="callout error">{{ error }}</div>

        <template v-if="tab === 'data' && structure">
            <form class="card filter-bar" @submit.prevent>
                <div class="chips" :class="{ full: filters.length > 0 }">
                    <FilterIcon class="icon-sm faint bar-icon" />
                    <span
                        v-if="filters.length === 0"
                        class="muted small"
                        title="Right-click a cell or a column header to filter by it"
                    >
                        No filters – showing all rows
                    </span>
                    <template v-for="chip in chips" :key="chip.index">
                        <span v-if="chip.index > 0" class="and">and</span>
                        <span class="chip">
                            <button
                                type="button"
                                class="chip-body"
                                data-filter-trigger
                                :title="`Edit the filter on ${chip.filter.column}`"
                                :aria-label="`${chip.filter.column} ${chip.operator} ${chip.value}`.trim()"
                                @click="openColumnPanel(chip.filter.column, $event.currentTarget as HTMLElement)"
                            >
                                <span class="chip-column mono">{{ chip.filter.column }}</span>
                                <span class="chip-operator">{{ chip.operator }}</span>
                                <span v-if="chip.value" class="chip-value mono">{{ chip.value }}</span>
                            </button>
                            <button
                                type="button"
                                class="chip-remove"
                                :title="`Remove the filter on ${chip.filter.column}`"
                                @click="removeFilter(chip.index)"
                            >
                                <X class="icon-sm" />
                            </button>
                        </span>
                    </template>
                    <button
                        type="button"
                        class="btn ghost"
                        data-filter-trigger
                        @click="openPicker($event.currentTarget as HTMLElement)"
                    >
                        <Plus class="icon-sm" />Filter
                    </button>
                    <button v-if="filters.length > 0" type="button" class="btn ghost clear" @click="clearFilters">
                        Clear all
                    </button>
                </div>
                <button
                    type="button"
                    class="btn"
                    :class="{ active: filterRow }"
                    title="Show a filter input under every column"
                    @click="toggleFilterRow"
                >
                    <Rows3 class="icon-sm" />Filter row
                </button>
                <button
                    type="button"
                    class="btn"
                    :class="{ active: whereOpen }"
                    title="See the filters as SQL and continue in the query editor"
                    @click="toggleWhere"
                >
                    <Code2 class="icon-sm" />WHERE
                </button>
                <span class="spacer" />
                <template v-if="checked.size > 0">
                    <span class="selection">
                        {{ allMatching
                            ? matchingCount === null ? 'All matching selected' : `${count(matchingCount)} selected`
                            : `${checked.size} selected` }}
                    </span>
                    <div v-if="! allMatching" class="copy-wrap">
                        <button type="button" class="btn" @click="copyMenu = ! copyMenu">
                            <ClipboardCopy class="icon-sm" />Copy<ChevronDown class="icon-sm" />
                        </button>
                        <div v-if="copyMenu" class="copy-menu card" @mouseleave="copyMenu = false">
                            <button
                                v-for="item in copyFormats"
                                :key="item.format"
                                type="button"
                                @click="copyRows(item.format)"
                            >
                                {{ item.label }}
                            </button>
                        </div>
                    </div>
                    <button
                        v-if="canEdit && bulkColumns.length > 0"
                        type="button"
                        class="btn"
                        @click="askBulkUpdate"
                    >
                        <PenLine class="icon-sm" />Set value
                    </button>
                    <button v-if="canEdit" type="button" class="btn danger" @click="askDeleteRows">
                        <Trash2 class="icon-sm" />Delete {{ selectedCount === 1 ? 'row' : rowsLabel(selectedCount) }}
                    </button>
                    <button
                        type="button"
                        class="btn ghost icon-only"
                        title="Clear the selection"
                        @click="clearSelection"
                    >
                        <X class="icon-sm" />
                    </button>
                </template>
                <ViewsMenu
                    v-if="page"
                    :views="views"
                    :active="activeView"
                    :modified="viewModified"
                    :busy="viewBusy"
                    @apply="applyView"
                    @save-as="saveViewAs"
                    @update="updateView"
                    @rename="renameView"
                    @share="shareView"
                    @remove="removeView"
                    @copy-link="copyViewLink"
                />
                <ColumnsMenu
                    v-if="page"
                    :columns="layout.arranged.value"
                    :hidden="layout.hidden.value"
                    :customized="layout.customized.value"
                    @toggle="layout.toggle"
                    @move="layout.move"
                    @reset="layout.reset"
                />
                <button
                    v-if="canEdit"
                    type="button"
                    class="btn"
                    @click="startInsert()"
                >
                    <Plus class="icon-sm" />Row
                </button>
                <button
                    v-if="canGenerate"
                    type="button"
                    class="btn"
                    title="Insert made-up rows for testing"
                    @click="generating = true"
                >
                    <Dices class="icon-sm" />Generate
                </button>
                <div class="export">
                    <Download class="icon-sm faint" />
                    <a :href="exportUrl('csv')">CSV</a>
                    <a :href="exportUrl('json')">JSON</a>
                    <a :href="exportUrl('sql')">SQL</a>
                </div>
                <div v-if="whereOpen" class="where">
                    <textarea
                        v-model="whereDraft"
                        class="input mono where-sql"
                        spellcheck="false"
                        aria-label="WHERE condition"
                        :placeholder="'No filters yet. Write a condition, for example total > 100'"
                    />
                    <div class="where-actions">
                        <button type="button" class="btn primary" @click="openWhereInQuery">
                            <ArrowRight class="icon-sm" />Open in Query
                        </button>
                        <span class="muted small">
                            The conditions of the chips as SQL. Edit them freely and run the query in the editor.
                        </span>
                    </div>
                </div>
            </form>

            <div v-if="canEdit && allChecked && morePages" class="select-all-bar" role="status">
                <template v-if="allMatching">
                    <span>
                        <template v-if="matchingCount === null">Counting the matching rows…</template>
                        <template v-else-if="loadedFilters.length === 0">
                            All <strong>{{ rowsLabel(matchingCount) }}</strong> of the table are selected.
                        </template>
                        <template v-else>
                            All <strong>{{ rowsLabel(matchingCount) }}</strong> matching the filters are selected.
                        </template>
                    </span>
                    <button type="button" class="btn ghost link-btn" @click="clearSelection">Clear selection</button>
                </template>
                <template v-else>
                    <span>All {{ checked.size }} rows on this page are selected.</span>
                    <button type="button" class="btn ghost link-btn" @click="selectAllMatching">
                        {{ loadedFilters.length === 0
                            ? 'Select all rows of the table'
                            : exactCount === null
                                ? 'Select all rows matching the filters'
                                : `Select all ${count(exactCount)} matching rows` }}
                    </button>
                </template>
            </div>

            <div class="split">
                <div class="card grid-card">
                    <div ref="grid" class="table-scroll" tabindex="0" @keydown="onGridKey">
                        <table v-if="page" class="data-table cells clickable">
                            <thead>
                                <tr>
                                    <th class="row-check" @click.stop>
                                        <input
                                            type="checkbox"
                                            :checked="allChecked"
                                            :indeterminate="checked.size > 0 && ! allChecked"
                                            title="Select all rows on this page"
                                            @change="toggleAllRows"
                                        >
                                    </th>
                                    <th
                                        v-for="column in columns"
                                        :key="column"
                                        class="sortable"
                                        :class="[{
                                            num: isNumeric(column),
                                            dragging: dragged === column,
                                            filtered: columnFilter(column) !== null,
                                        }, dropClass(column)]"
                                        :style="columnStyle(column)"
                                        :data-column="column"
                                        draggable="true"
                                        title="Click to sort, drag to move the column, right-click for filters"
                                        @click="onHeaderClick(column)"
                                        @contextmenu.prevent="openHeaderMenu(column, $event)"
                                        @dragstart="onHeaderDragStart($event, column)"
                                        @dragover="onHeaderDragOver($event, column)"
                                        @drop="onHeaderDrop"
                                        @dragend="endHeaderDrag"
                                    >
                                        <span class="th" :class="{ numeric: isNumeric(column) }">
                                            <span class="th-name">
                                                <KeyRound v-if="page.primaryKey.includes(column)" class="icon-sm key" />
                                                <Link2
                                                    v-else-if="foreignKeyByColumn.get(column)"
                                                    class="icon-sm fk-icon"
                                                />
                                                {{ column }}
                                                <span v-if="sort === column" class="sort">
                                                    {{ direction === 'asc' ? '↑' : '↓' }}
                                                </span>
                                                <button
                                                    type="button"
                                                    class="th-menu"
                                                    :class="{ active: columnFilter(column) !== null }"
                                                    data-filter-trigger
                                                    :title="`Sort and filter ${column}`"
                                                    :aria-label="`Sort and filter ${column}`"
                                                    draggable="false"
                                                    @click.stop="openHeaderMenu(column, $event)"
                                                >
                                                    <FilterIcon v-if="columnFilter(column)" class="icon-sm" />
                                                    <ChevronDown v-else class="icon-sm" />
                                                </button>
                                            </span>
                                            <span class="th-type">
                                                <template v-if="foreignKeyByColumn.get(column)">
                                                    → {{ foreignKeyByColumn.get(column)?.referencedTable }}
                                                </template>
                                                <template v-else>{{ columnDefinition(column)?.columnType }}</template>
                                            </span>
                                        </span>
                                        <span
                                            class="col-resize"
                                            :class="{ active: resizing === column }"
                                            title="Drag to resize, double-click to fit"
                                            @mousedown.stop.prevent="startResize($event, column)"
                                            @click.stop
                                            @dblclick.stop="layout.resize(column, null)"
                                        />
                                    </th>
                                </tr>
                                <tr v-if="filterRow" class="filter-row">
                                    <th class="row-check" />
                                    <th v-for="column in columns" :key="column" :style="columnStyle(column)">
                                        <span
                                            v-if="kindOf(column) === 'number' || kindOf(column) === 'text'"
                                            class="row-input"
                                        >
                                            <input
                                                class="input mono"
                                                :class="{ active: columnFilter(column) !== null }"
                                                :value="rowValue(column)"
                                                :placeholder="rowPlaceholder(column)"
                                                :aria-label="`Filter ${column}`"
                                                @input="setRowDraft(column, $event)"
                                                @keydown.enter.prevent="commitRow(column)"
                                                @keydown.esc="rowDrafts = {}"
                                                @blur="commitRow(column)"
                                            >
                                            <span v-if="rowHint(column)" class="row-hint">{{ rowHint(column) }}</span>
                                        </span>
                                        <button
                                            v-else-if="kindOf(column) !== 'other'"
                                            type="button"
                                            class="row-button"
                                            :class="{ active: columnFilter(column) !== null }"
                                            data-filter-trigger
                                            @click="openColumnPanel(column, $event.currentTarget as HTMLElement)"
                                        >
                                            <span class="row-button-text">{{ rowButtonText(column) }}</span>
                                            <ChevronDown class="icon-sm" />
                                        </button>
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="(row, index) in page.rows"
                                    :key="index"
                                    :class="{ selected: index === selectedIndex, checked: checked.has(index) }"
                                    @click="scheduleSelect(row, index)"
                                >
                                    <td class="row-check" @click.stop="toggleRow(index)">
                                        <input
                                            type="checkbox"
                                            :checked="checked.has(index)"
                                            @click.stop
                                            @change="toggleRow(index)"
                                        >
                                    </td>
                                    <td
                                        v-for="column in columns"
                                        :key="column"
                                        :class="[cellClasses(index, column, row[column]), {
                                            cursor: isCursor(index, column),
                                        }]"
                                        :style="columnStyle(column)"
                                        :title="cellTitle(index, column)"
                                        @mousedown="placeCursor(index, column)"
                                        @dblclick="editCell(index, column)"
                                        @contextmenu.prevent="onCellContext(index, column, $event)"
                                        @touchstart.passive="startPress(index, column, $event)"
                                        @touchend="cancelPress"
                                        @touchmove.passive="cancelPress"
                                    >
                                        <div
                                            v-if="isEditing(index, column) && editingCell"
                                            class="cell-editor"
                                            @click.stop
                                        >
                                            <span v-if="cellChoices(column)" class="cell-select">
                                                <select
                                                    class="cell-input"
                                                    :value="editingCell.value ?? ''"
                                                    @change="chooseCellValue"
                                                    @keydown="onCellKey"
                                                    @blur="commitCellEdit(false)"
                                                >
                                                    <option v-if="editingCell.value === null" value="">NULL</option>
                                                    <option
                                                        v-for="choice in cellChoices(column)"
                                                        :key="choice"
                                                        :value="choice"
                                                    >
                                                        {{ choice }}
                                                    </option>
                                                </select>
                                                <ChevronDown class="icon-sm chevron" />
                                            </span>
                                            <input
                                                v-else
                                                class="cell-input"
                                                :value="editingCell.value ?? ''"
                                                :placeholder="editingCell.value === null ? 'NULL' : ''"
                                                @input="editingCell.value = ($event.target as HTMLInputElement).value"
                                                @keydown="onCellKey"
                                                @blur="commitCellEdit(false)"
                                            >
                                            <DatePicker
                                                v-if="cellDateType(column)"
                                                :data-type="cellDateType(column) ?? ''"
                                                :value="editingCell.value"
                                                compact
                                                @pick="pickCellDate"
                                            />
                                            <button
                                                v-if="columnDefinition(column)?.nullable"
                                                class="null-button"
                                                title="Set NULL"
                                                @mousedown.prevent="setCellNull"
                                            >
                                                NULL
                                            </button>
                                        </div>
                                        <a
                                            v-else-if="foreignKeyByColumn.get(column) && row[column] !== null"
                                            href="#"
                                            class="fk"
                                            :class="{ inferred: foreignKeyByColumn.get(column)?.inferred }"
                                            @click.prevent.stop="followColumn(column, row[column])"
                                            @mouseenter="showPreview($event, column, row[column])"
                                            @mouseleave="hidePreview"
                                        >{{ cell(row[column]) }}</a>
                                        <template v-else>{{ cell(row[column]) }}</template>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                        <div v-else class="card-body skeletons">
                            <div v-for="index in 8" :key="index" class="skeleton" />
                        </div>
                        <div v-if="page && page.rows.length === 0" class="empty-state">
                            <span class="empty-icon"><FilterIcon class="icon" /></span>
                            <h3>No rows</h3>
                            <p>{{ filters.length > 0 ? 'No row matches the filters.' : 'The table is empty.' }}</p>
                            <button
                                v-if="filters.length > 0"
                                type="button"
                                class="btn"
                                @click="removeFilter(filters.length - 1)"
                            >
                                <Undo2 class="icon-sm" />Remove the last filter
                            </button>
                        </div>
                    </div>
                    <div class="pager">
                        <span v-if="! selected && mode !== 'insert'" class="edit-hint faint">
                            <template v-if="canEdit">
                                <Pencil class="icon-sm" />Double-click or <span class="kbd">↵</span> to edit ·
                                <span class="kbd">tab</span> next ·
                            </template>
                            <span class="kbd">←↑↓→</span> move · <span class="kbd">space</span> select ·
                            <span class="kbd">⌘C</span> copy
                        </span>
                        <button
                            class="btn icon-only"
                            :disabled="busy || (cursors.length === 1 && offset === 0)"
                            title="Previous page"
                            @click="previous"
                        >
                            <ArrowLeft class="icon-sm" />
                        </button>
                        <span class="small">Page {{ pageNumber }}</span>
                        <button
                            class="btn icon-only"
                            :disabled="busy || ! page?.hasMore"
                            title="Next page"
                            @click="next"
                        >
                            <ArrowRight class="icon-sm" />
                        </button>
                        <span class="select">
                            <select v-model.number="limit" @change="reset">
                                <option :value="50">50 rows</option>
                                <option :value="100">100 rows</option>
                                <option :value="500">500 rows</option>
                            </select>
                            <ChevronDown class="icon-sm chevron" />
                        </span>
                        <span class="spacer" />
                        <span v-if="exactCount !== null" class="badge accent">{{ count(exactCount) }} matching</span>
                        <button v-else class="btn ghost" @click="countExact">Count matching rows</button>
                    </div>
                    <code v-if="page" class="sql-line">{{ page.sql }}</code>
                </div>

                <aside v-if="selected || mode === 'insert'" class="card detail">
                    <div class="card-head">
                        <h3>{{ mode === 'insert' ? 'New row' : mode === 'edit' ? 'Edit row' : 'Row detail' }}</h3>
                        <span class="spacer" />
                        <button
                            v-if="mode === 'view' && canEdit"
                            class="btn ghost icon-only"
                            title="Edit"
                            @click="startEdit"
                        >
                            <Pencil class="icon-sm" />
                        </button>
                        <button
                            v-if="mode === 'view' && canEdit"
                            class="btn ghost icon-only danger"
                            title="Delete"
                            @click="mutate('delete')"
                        >
                            <Trash2 class="icon-sm" />
                        </button>
                        <button
                            class="btn ghost icon-only"
                            title="Close"
                            @click="closeDetail"
                        >
                            <X class="icon-sm" />
                        </button>
                    </div>
                    <div v-if="mode === 'view' && selected" class="card-body scroll detail-body">
                        <dl>
                            <template v-for="column in structure.columns" :key="column.name">
                                <dt>
                                    {{ column.name }}
                                    <span class="faint">{{ column.columnType }}</span>
                                </dt>
                                <dd :class="cellClass(selected[column.name])">
                                    <a
                                        v-if="foreignKeyByColumn.get(column.name) && selected[column.name] !== null"
                                        href="#"
                                        @click.prevent="followColumn(column.name, selected[column.name])"
                                    >
                                        {{ cell(selected[column.name]) }} →
                                        {{ foreignKeyByColumn.get(column.name)?.referencedTable }}
                                    </a>
                                    <CellValueView v-else :value="selected[column.name]" />
                                </dd>
                            </template>
                        </dl>
                        <template v-if="references.length > 0">
                            <h4 class="section-title"><Link2 class="icon-sm icon" />Referenced by</h4>
                            <a
                                v-for="reference in references"
                                :key="`${reference.table}.${reference.columns.join()}`"
                                href="#"
                                class="reference"
                                @click.prevent="followReference(reference)"
                            >
                                <span class="mono">{{ reference.table }}.{{ reference.columns.join(', ') }}</span>
                                <span v-if="reference.inferred" class="badge">inferred</span>
                                <span class="spacer" />
                                <span
                                    class="badge accent"
                                >
                                    {{ reference.count }}{{ reference.limited ? '+' : '' }}
                                </span>
                            </a>
                        </template>
                    </div>
                    <form
                        v-else
                        class="card-body scroll detail-body edit"
                        @submit.prevent="mutate(mode === 'insert' ? 'insert' : 'update')"
                    >
                        <div v-for="column in editableColumns" :key="column.name" class="field">
                            <span class="field-label">
                                {{ column.name }} <span class="faint">{{ column.columnType }}</span>
                            </span>
                            <span v-if="column.comment" class="field-hint">{{ column.comment }}</span>
                            <RowField
                                :column="column"
                                :value="draft[column.name] ?? null"
                                :value-function="draftFunctions[column.name] ?? ''"
                                :postgres="postgres"
                                :suggestions="suggestions[column.name] ?? []"
                                :file="draftFiles[column.name] ?? null"
                                :stored-bytes="storedBytes(column.name)"
                                @update:value="draft[column.name] = $event"
                                @update:value-function="draftFunctions[column.name] = $event"
                                @update:file="setFile(column.name, $event)"
                            />
                        </div>
                        <div class="form-actions">
                            <label class="after-save">
                                <span class="faint">After saving</span>
                                <span class="select">
                                    <select v-model="afterSave" aria-label="After saving">
                                        <option value="close">Close</option>
                                        <option v-if="mode === 'insert'" value="another">Insert another row</option>
                                        <option v-else value="next">Edit the next row</option>
                                    </select>
                                    <ChevronDown class="icon-sm chevron" />
                                </span>
                            </label>
                            <button type="button" class="btn" @click="cancelEdit">
                                Cancel
                            </button>
                            <button
                                v-if="mode === 'edit'"
                                type="button"
                                class="btn"
                                title="Insert these values as a new row and keep the original"
                                @click="mutate('insert', true)"
                            >
                                Save as new row
                            </button>
                            <button type="submit" class="btn primary">Review SQL</button>
                        </div>
                    </form>
                </aside>
            </div>
        </template>

        <template v-if="tab === 'relations' && structure">
            <div class="card relation-graph-card">
                <div class="card-head">
                    <Network class="icon-sm faint" />
                    <h3>How {{ table }} connects to other tables</h3>
                    <span class="spacer" />
                    <span class="faint small">arrows point to the referenced table · hover to highlight</span>
                </div>
                <div class="relation-canvas">
                    <RelationGraph
                        v-if="relationData"
                        :tables="relationData.tables"
                        :keys="relationKeys"
                        :focus="table"
                        @open="openTable"
                        @focus="focusRelations"
                    />
                </div>
            </div>
            <div class="two">
                <div class="card">
                    <div class="card-head">
                        <ArrowRight class="icon-sm faint" />
                        <h3>References</h3>
                        <span class="badge">{{ structure.foreignKeys.length }}</span>
                        <span class="faint small">tables this one points to</span>
                    </div>
                    <div v-if="structure.foreignKeys.length === 0" class="empty-state compact">
                        <p>{{ table }} does not reference any table.</p>
                    </div>
                    <div v-for="key in structure.foreignKeys" :key="key.name" class="relation-row">
                        <div class="relation-flow">
                            <span class="pill local">{{ key.columns.join(', ') }}</span>
                            <ArrowRight class="icon-sm faint" />
                            <RouterLink
                                :to="`/c/${connection}/db/${key.referencedDatabase}/t/${key.referencedTable}`"
                                class="pill target"
                            >
                                {{ referenceLabel(key) }}
                            </RouterLink>
                        </div>
                        <div class="relation-meta">
                            <span v-if="key.inferred" class="badge">inferred from the name</span>
                            <template v-else>
                                <span
                                    class="badge"
                                    :class="actionClass(key.onDelete)"
                                >
                                    on delete {{ key.onDelete.toLowerCase() }}
                                </span>
                                <span
                                    class="badge"
                                    :class="actionClass(key.onUpdate)"
                                >
                                    on update {{ key.onUpdate.toLowerCase() }}
                                </span>
                                <span class="faint mono small">{{ key.name }}</span>
                            </template>
                        </div>
                    </div>
                </div>
                <div class="card">
                    <div class="card-head">
                        <ArrowLeft class="icon-sm faint" />
                        <h3>Referenced by</h3>
                        <span class="badge">{{ structure.referencedBy.length }}</span>
                        <span class="faint small">tables pointing to this one</span>
                    </div>
                    <div v-if="structure.referencedBy.length === 0" class="empty-state compact">
                        <p>No table references {{ table }}.</p>
                    </div>
                    <div v-for="key in structure.referencedBy" :key="`${key.table}.${key.name}`" class="relation-row">
                        <div class="relation-flow">
                            <RouterLink :to="`/c/${connection}/db/${database}/t/${key.table}`" class="pill target">
                                {{ key.table }}.{{ key.columns.join(', ') }}
                            </RouterLink>
                            <ArrowRight class="icon-sm faint" />
                            <span class="pill local">{{ key.referencedColumns.join(', ') }}</span>
                        </div>
                        <div class="relation-meta">
                            <span v-if="key.inferred" class="badge">inferred from the name</span>
                            <template v-else>
                                <span
                                    class="badge"
                                    :class="actionClass(key.onDelete)"
                                >
                                    on delete {{ key.onDelete.toLowerCase() }}
                                </span>
                                <span class="faint mono small">{{ key.name }}</span>
                            </template>
                        </div>
                    </div>
                </div>
            </div>
            <p class="faint small">
                Select a row on the Data tab to see how many rows of other tables reference it.
            </p>
        </template>

        <template v-if="tab === 'structure' && structure">
            <div v-if="canAlter" class="card structure-bar">
                <label class="switch">
                    <input v-model="saveBeforeAlter" type="checkbox">
                    <span class="track" />
                    Save a state before each change
                </label>
                <span class="spacer" />
                <form v-if="renaming !== null" class="rename" @submit.prevent="confirmRename">
                    <input v-model="renaming" class="input mono" autocomplete="off" spellcheck="false">
                    <button type="submit" class="btn primary">Rename</button>
                    <button type="button" class="btn ghost" @click="renaming = null">Cancel</button>
                </form>
                <form v-else-if="copying !== null" class="rename" @submit.prevent="confirmCopy">
                    <span v-if="copyDatabases.length > 1" class="select">
                        <select v-model="copying.database" aria-label="Database of the copy">
                            <option v-for="name in copyDatabases" :key="name" :value="name">
                                {{ name === database ? `${name} (this database)` : name }}
                            </option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                    <input
                        v-model="copying.name"
                        class="input mono"
                        autocomplete="off"
                        spellcheck="false"
                        aria-label="Name of the copy"
                    >
                    <label class="switch nowrap">
                        <input v-model="copying.withData" type="checkbox"><span class="track" />With rows
                    </label>
                    <button type="submit" class="btn primary">Copy</button>
                    <button type="button" class="btn ghost" @click="copying = null">Cancel</button>
                </form>
                <template v-else>
                    <button class="btn" @click="renameTable"><PenLine class="icon-sm" />Rename table</button>
                    <button
                        v-if="structure.table.type !== 'view'"
                        class="btn"
                        title="Create a new table with the same structure"
                        @click="startCopy"
                    >
                        <Copy class="icon-sm" />Copy table
                    </button>
                </template>
                <button class="btn danger" @click="destructive({ operation: 'truncateTable' }, `Empty ${table}?`)">
                    <Eraser class="icon-sm" />Empty
                </button>
                <button class="btn danger" @click="destructive({ operation: 'dropTable' }, `Delete table ${table}?`)">
                    <Trash2 class="icon-sm" />Delete table
                </button>
            </div>
            <div v-if="altering" class="callout accent"><span class="spinner" />{{ altering }}</div>
            <div class="card">
                <div class="card-head">
                    <h3>Columns</h3><span class="badge">{{ structure.columns.length }}</span>
                    <span class="spacer" />
                    <button v-if="canAlter" class="btn" @click="openStructure('addColumn', null)">
                        <Plus class="icon-sm" />Add column
                    </button>
                </div>
                <div class="table-scroll">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th v-if="canReorder" class="grip-cell" />
                                <th>Name</th>
                                <th>Type</th>
                                <th>Null</th>
                                <th>Default</th>
                                <th>Extra</th>
                                <th>Comment</th>
                                <th v-if="canAlter" class="row-actions" />
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="column in structure.columns"
                                :key="column.name"
                                :class="[{ moving: movingColumn === column.name }, columnDropClass(column.name)]"
                                :draggable="canReorder && movable(column)"
                                @dragstart="onColumnDragStart($event, column)"
                                @dragover="onColumnDragOver($event, column.name)"
                                @drop="onColumnDrop"
                                @dragend="endColumnDrag"
                            >
                                <td
                                    v-if="canReorder"
                                    class="grip-cell"
                                    :class="{ fixed: ! movable(column) }"
                                    :title="movable(column)
                                        ? 'Drag to move the column'
                                        : 'Generated columns and ON UPDATE columns keep their place'"
                                >
                                    <GripVertical class="icon-sm" :class="{ disabled: ! movable(column) }" />
                                </td>
                                <td>
                                    <span class="column-name">
                                        <KeyRound
                                            v-if="structure.primaryKey.includes(column.name)"
                                            class="icon-sm key"
                                        />
                                        {{ column.name }}
                                    </span>
                                </td>
                                <td class="mono column-type">{{ column.columnType }}</td>
                                <td>{{ column.nullable ? 'yes' : '' }}</td>
                                <td v-if="column.expression !== undefined" class="mono generated-as">
                                    <span class="faint">AS</span> {{ column.expression }}
                                </td>
                                <td v-else class="mono muted">{{ column.defaultValue }}</td>
                                <td class="muted">{{ column.extra }}</td>
                                <td class="muted">{{ column.comment }}</td>
                                <td v-if="canAlter" class="row-actions">
                                    <button
                                        class="btn ghost icon-only"
                                        title="Edit column"
                                        @click="openStructure('modifyColumn', column)"
                                    >
                                        <Pencil class="icon-sm" />
                                    </button>
                                    <button
                                        class="btn ghost icon-only danger"
                                        title="Drop column"
                                        @click="dropColumn(column.name)"
                                    >
                                        <Trash2 class="icon-sm" />
                                    </button>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="two">
                <div class="card">
                    <div class="card-head">
                        <h3>Indexes</h3><span class="badge">{{ structure.indexes.length }}</span>
                        <span class="spacer" />
                        <button v-if="canAlter" class="btn" @click="openStructure('addIndex', null)">
                            <Plus class="icon-sm" />Add index
                        </button>
                    </div>
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th>Columns</th>
                                <th>Kind</th>
                                <th class="num">Cardinality</th>
                                <th v-if="canAlter" class="row-actions" />
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="index in structure.indexes" :key="index.name">
                                <td class="mono">{{ index.name }}</td>
                                <td>{{ index.columns.join(', ') }}</td>
                                <td>
                                    <span v-if="index.primary" class="badge accent">primary</span>
                                    <span v-else-if="index.unique" class="badge info">unique</span>
                                    <span v-else class="badge">{{ index.type.toLowerCase() }}</span>
                                </td>
                                <td class="num">{{ index.cardinality ?? '' }}</td>
                                <td v-if="canAlter" class="row-actions">
                                    <button
                                        class="btn ghost icon-only danger"
                                        title="Drop index"
                                        @click="dropIndex(index.name)"
                                    >
                                        <Trash2 class="icon-sm" />
                                    </button>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div class="card">
                    <div class="card-head">
                        <h3>Relations</h3>
                        <span class="badge">{{ structure.foreignKeys.length + structure.referencedBy.length }}</span>
                        <span class="spacer" />
                        <button v-if="canAlter" class="btn" @click="openStructure('addForeignKey', null)">
                            <Plus class="icon-sm" />Add foreign key
                        </button>
                    </div>
                    <div class="card-body relations">
                        <p
                            v-if="structure.foreignKeys.length + structure.referencedBy.length === 0"
                            class="muted small"
                        >
                            No foreign keys in either direction.
                        </p>
                        <div v-for="key in structure.foreignKeys" :key="key.name" class="relation">
                            <span class="badge info">out</span>
                            <span class="mono">{{ key.columns.join(', ') }}</span> →
                            <RouterLink
                                :to="`/c/${connection}/db/${key.referencedDatabase}/t/${key.referencedTable}`"
                                class="mono"
                            >
                                {{ key.referencedTable }}.{{ key.referencedColumns.join(', ') }}
                            </RouterLink>
                            <span v-if="key.inferred" class="badge">inferred</span>
                            <span class="spacer" />
                            <button
                                v-if="canAlter && ! key.inferred"
                                class="btn ghost icon-only danger"
                                title="Drop foreign key"
                                @click="simpleChange({ operation: 'dropForeignKey', name: key.name })"
                            >
                                <Trash2 class="icon-sm" />
                            </button>
                        </div>
                        <div v-for="key in structure.referencedBy" :key="`in-${key.name}`" class="relation">
                            <span class="badge success">in</span>
                            <RouterLink :to="`/c/${connection}/db/${database}/t/${key.table}`" class="mono">
                                {{ key.table }}.{{ key.columns.join(', ') }}
                            </RouterLink>
                            → <span class="mono">{{ key.referencedColumns.join(', ') }}</span>
                            <span v-if="key.inferred" class="badge">inferred</span>
                        </div>
                    </div>
                </div>
            </div>
            <div v-if="structure.table.type === 'table' && engine !== 'sqlite'" class="card">
                <div class="card-head">
                    <h3>Checks</h3><span class="badge">{{ structure.checks.length }}</span>
                    <span class="spacer" />
                    <button v-if="canAlter" class="btn" @click="openStructure('addCheck', null)">
                        <Plus class="icon-sm" />Add check
                    </button>
                </div>
                <div class="card-body relations">
                    <p v-if="structure.checks.length === 0" class="muted small">
                        No CHECK constraints. Add one to make the database refuse rows that break a rule.
                    </p>
                    <div v-for="check in structure.checks" :key="check.name" class="relation check">
                        <ShieldCheck class="icon-sm muted" />
                        <span class="mono check-name">{{ check.name }}</span>
                        <code class="mono check-expression">{{ check.expression }}</code>
                        <span class="spacer" />
                        <button
                            v-if="canAlter"
                            class="btn ghost icon-only danger"
                            title="Drop check"
                            @click="simpleChange({ operation: 'dropCheck', name: check.name })"
                        >
                            <Trash2 class="icon-sm" />
                        </button>
                    </div>
                </div>
            </div>
            <TableOperations
                v-if="structure.table.type === 'table'"
                :connection="connection"
                :database="database"
                :table="table"
                :structure="structure"
                :engine="engine"
                :writable="canAlter"
                @change="simpleChange"
            />
            <div class="card">
                <div class="card-head"><h3>CREATE statement</h3></div>
                <div class="card-body"><pre class="code-block">{{ structure.createSql }}</pre></div>
            </div>
            <StructureDialog
                v-if="structureMode"
                :mode="structureMode"
                :structure="structure"
                :column="structureColumn"
                :tables="allTables"
                :engine="engine"
                @close="structureMode = null"
                @submit="submitStructure"
            />
        </template>
        <Transition name="toast">
            <div
                v-if="toast"
                class="toast card"
                :class="toast.tone"
                @mouseenter="holdToast"
                @mouseleave="scheduleToastClose"
            >
                <Check v-if="toast.tone === 'success'" class="icon-sm toast-icon" />
                <CircleAlert v-else class="icon-sm toast-icon" />
                <div class="toast-text">
                    <strong>{{ toast.message }}</strong>
                    <code v-if="toast.sql" class="toast-sql">{{ toast.sql }}</code>
                </div>
                <button v-if="toast.undo" class="btn ghost" @click="runUndo"><Undo2 class="icon-sm" />Undo</button>
                <button class="btn ghost icon-only" title="Close" @click="toast = null"><X class="icon-sm" /></button>
            </div>
        </Transition>
        <DangerDialog
            v-if="rowDeletion"
            :title="rowDeletion.count === 1
                ? `Delete a row from ${table}`
                : `Delete ${rowsLabel(rowDeletion.count)} from ${table}`"
            :message="(rowDeletion.matching
                ? matchingMessage('removed', 'deleted')
                : 'The rows are removed in one transaction; if any of them fails, nothing is deleted.') + cascadeNote"
            :code="shownStatements"
            :expected="rowDeletion.matching ? table : null"
            :action="rowDeletion.count === 1 ? 'Delete row' : `Delete ${rowsLabel(rowDeletion.count)}`"
            :busy="rowDeletion.busy"
            :error="rowDeletion.error"
            @confirm="confirmDeleteRows"
            @close="rowDeletion = null"
        />
        <GenerateDialog
            v-if="generating"
            :root="root"
            :table="table"
            @done="onGenerated"
            @close="generating = false"
        />
        <DangerDialog
            v-if="bulk"
            kind="change"
            :title="`Set a value in ${rowsLabel(bulk.count)} of ${table}`"
            :message="bulk.matching
                ? matchingMessage('changed', 'changed')
                : 'The selected rows get the same value in one transaction; if any of them fails, nothing changes.'"
            :code="bulkCode"
            :expected="bulk.matching ? table : null"
            :action="`Update ${rowsLabel(bulk.count)}`"
            :busy="bulk.busy"
            :error="bulk.error"
            @confirm="confirmBulk"
            @close="bulk = null"
        >
            <div class="bulk-fields">
                <label class="field">
                    <span class="label">Column</span>
                    <span class="select">
                        <select v-model="bulk.column" :disabled="bulk.busy">
                            <option v-for="column in bulkColumns" :key="column.name" :value="column.name">
                                {{ column.name }}
                            </option>
                        </select>
                        <ChevronDown class="icon-sm chevron" />
                    </span>
                </label>
                <label class="field grow">
                    <span class="label">New value</span>
                    <input
                        v-model="bulk.value"
                        class="input mono"
                        :disabled="bulk.busy || bulk.isNull"
                        :placeholder="bulk.isNull ? 'NULL' : 'value'"
                    >
                </label>
            </div>
            <label v-if="bulkNullable" class="switch">
                <input v-model="bulk.isNull" type="checkbox" :disabled="bulk.busy">
                <span class="track" />
                Set NULL
            </label>
        </DangerDialog>
        <div
            v-if="preview"
            class="card preview"
            :style="{ top: `${preview.y}px`, left: `${preview.x}px` }"
            @mouseenter="keepPreview"
            @mouseleave="hidePreview"
        >
            <div class="preview-head">
                <span class="mono">{{ preview.table }}</span>
                <span class="spacer" />
                <button class="btn ghost small-btn" @click="openPreview">
                    Open row<ArrowRight class="icon-sm" />
                </button>
            </div>
            <div
                v-if="preview.row === null"
                class="faint small preview-body"
            >
                {{ preview.loading ? 'Loading…' : 'Not found' }}
            </div>
            <dl v-else class="preview-body">
                <template v-for="[key, item] in previewFields" :key="key">
                    <dt>{{ key }}</dt>
                    <dd :class="cellClass(item)">{{ cell(item) }}</dd>
                </template>
            </dl>
        </div>
        <FloatingPanel
            v-if="popup"
            :anchor="popup.anchor"
            :label="popup.kind === 'cell' ? 'Cell actions' : 'Column filter'"
            :width="popup.kind === 'cell' ? 270 : 300"
            @close="popup = null"
        >
            <ColumnFilterPanel
                v-if="popup.kind === 'column' && columnDefinition(popup.column)"
                :key="popupSerial"
                :column="columnDefinition(popup.column) as Column"
                :kind="kindOf(popup.column)"
                :filter="popup.draft ?? columnFilter(popup.column)"
                :others="filters.filter((filter) => filter.column !== (popup?.kind === 'column' ? popup.column : ''))"
                :root="root"
                :connection="connection"
                :engine="engine"
                :foreign-key="foreignKeyByColumn.get(popup.column) ?? null"
                :sorted="sort === popup.column ? direction : null"
                :hideable="columns.includes(popup.column) && columns.length > 1"
                @apply="(filter, labels) => popup?.kind === 'column' && setColumnFilter(popup.column, filter, labels)"
                @sort="(order) => popup?.kind === 'column' && sortColumn(popup.column, order)"
                @hide="popup?.kind === 'column' && hideColumn(popup.column)"
            />
            <CellFilterMenu
                v-else-if="popupCell"
                :key="popupSerial"
                :column="popupCell.column"
                :kind="popupCell.kind"
                :value="popupCell.value"
                :nullable="popupCell.nullable"
                :with-time="popupCell.withTime"
                :label="popupCell.label"
                :editable="canEdit"
                @filter="(filter) => setColumnFilter(filter.column, filter)"
                @contains="filterContaining"
                @copy="copyCellValue"
                @copy-condition="copyCellCondition"
                @follow="followCell"
                @edit="editPopupCell"
            />
            <div v-else-if="popup.kind === 'picker'" class="picker">
                <input
                    v-model="pickerTerm"
                    class="input"
                    placeholder="Filter by column…"
                    aria-label="Find a column"
                    data-autofocus
                    @keydown.enter.prevent="pickerColumns[0] && pickColumn(pickerColumns[0].name)"
                >
                <div class="picker-list">
                    <button
                        v-for="column in pickerColumns"
                        :key="column.name"
                        type="button"
                        @click="pickColumn(column.name)"
                    >
                        <span class="mono">{{ column.name }}</span>
                        <span class="picker-type mono">{{ column.columnType }}</span>
                    </button>
                    <p v-if="pickerColumns.length === 0" class="muted small">No column matches</p>
                </div>
            </div>
        </FloatingPanel>
    </div>
</template>

<style scoped>
.head {
    display: flex;
    align-items: center;
    gap: 10px;
}

.head-icon {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 9px;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.head-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.head-text h2 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.head > .btn,
.head-icon {
    flex-shrink: 0;
}

h2 {
    font-size: 18px;
    font-weight: 650;
}

.small {
    font-size: 12px;
}

.filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
}

.bar-icon {
    flex: none;
}

@media (max-width: 600px) {
    .bar-icon {
        display: none;
    }
}

.chips {
    display: flex;
    flex: 1 1 320px;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.chips.full {
    flex-basis: 100%;
}

.and {
    color: var(--faint);
    font-size: 12px;
}

.chip {
    display: inline-flex;
    align-items: center;
    max-width: 100%;
    min-height: 30px;
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: 999px;
    background: var(--accent-soft);
}

.chip:hover {
    border-color: var(--accent);
}

.chip-body {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
    padding: 4px 2px 4px 11px;
    border: none;
    background: transparent;
    color: var(--text);
    font-size: 13px;
}

.chip-column {
    font-size: 12.5px;
    font-weight: 600;
}

.chip-operator {
    color: var(--accent-text);
    font-weight: 500;
    white-space: nowrap;
}

.chip-value {
    max-width: 260px;
    overflow: hidden;
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.chip-remove {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    margin-right: 3px;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--muted);
}

.chip-remove:hover {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--text);
}

.btn.active {
    border-color: transparent;
    background: var(--accent-soft);
    color: var(--accent-text);
}

.clear {
    color: var(--muted);
}

.where {
    flex-basis: calc(100% + 24px);
    margin: 2px -12px -10px;
    padding: 10px 12px;
    border-top: 1px solid var(--border);
}

.where-sql {
    width: 100%;
    min-height: 76px;
    resize: vertical;
    line-height: 1.5;
}

.where-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-top: 8px;
}

th.filtered {
    background: color-mix(in srgb, var(--accent-soft) 55%, transparent);
}

.th-menu {
    display: inline-grid;
    place-items: center;
    width: 22px;
    height: 22px;
    margin-left: 1px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--faint);
    opacity: 0;
}

.sortable:hover .th-menu,
.th-menu:focus-visible,
.th-menu.active {
    opacity: 1;
}

.th-menu:hover {
    background: var(--hover);
    color: var(--text);
}

.th-menu.active {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.filter-row th {
    padding: 5px 6px;
    background: var(--surface-2);
}

.row-input {
    position: relative;
    display: block;
}

.row-input .input,
.row-button {
    width: 100%;
    min-width: 90px;
    height: 30px;
    font-size: 12px;
}

.row-input .input {
    padding-right: 34px;
}

.row-input .input.active,
.row-button.active {
    border-color: var(--accent);
    background: var(--accent-soft);
}

.row-hint {
    position: absolute;
    top: 50%;
    right: 5px;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent);
    color: #fff;
    font-size: 10.5px;
    font-weight: 600;
    pointer-events: none;
    transform: translateY(-50%);
}

.row-button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--muted);
    font-weight: 400;
}

.row-button.active {
    color: var(--text);
}

.row-button-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.picker {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
}

.picker-list {
    display: flex;
    flex-direction: column;
    max-height: 300px;
    overflow-y: auto;
}

.picker-list button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 32px;
    padding: 6px 8px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 12.5px;
    text-align: left;
}

.picker-list button:hover,
.picker-list button:focus-visible {
    outline: none;
    background: var(--hover);
    color: var(--text);
}

.picker-type {
    overflow: hidden;
    color: var(--faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.empty-state .btn {
    margin-top: 8px;
}

.export {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 32px;
    padding: 0 6px 0 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 12.5px;
    font-weight: 600;
}

.export a {
    padding: 3px 6px;
    border-radius: 5px;
}

.export a:hover {
    background: var(--hover);
    text-decoration: none;
}

.split {
    display: flex;
    gap: 16px;
    align-items: flex-start;
}

.grid-card {
    flex: 1;
    min-width: 0;
    overflow: hidden;
}

.grid-card .table-scroll {
    max-height: calc(100vh - 380px);
    min-height: 200px;
}

.sortable {
    cursor: pointer;
    user-select: none;
}

.sortable:hover {
    color: var(--text);
}

.sortable.dragging {
    opacity: 0.45;
}

.sortable.drop-before {
    box-shadow: inset 2px 0 0 var(--accent);
}

.sortable.drop-after {
    box-shadow: inset -2px 0 0 var(--accent);
}

.col-resize {
    position: absolute;
    top: 0;
    right: -4px;
    bottom: 0;
    z-index: 2;
    width: 8px;
    cursor: col-resize;
}

.col-resize::after {
    position: absolute;
    top: 8px;
    bottom: 8px;
    left: 3px;
    width: 2px;
    border-radius: 1px;
    background: transparent;
    content: '';
}

.sortable:hover .col-resize::after {
    background: var(--border-strong);
}

.col-resize:hover::after,
.col-resize.active::after {
    background: var(--accent);
}

.th {
    display: inline-flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    padding: 5px 0;
}

.th.numeric {
    align-items: flex-end;
}

.th-name {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0;
}

.th-type {
    max-width: 220px;
    overflow: hidden;
    color: var(--faint);
    font-family: var(--mono);
    font-size: 10.5px;
    font-weight: 400;
    letter-spacing: 0;
    text-overflow: ellipsis;
}

.fk-icon {
    color: var(--accent);
}

.key {
    color: var(--warning);
}

.sort {
    color: var(--accent-text);
}

.fk {
    border-bottom: 1px solid var(--accent-soft);
}

.fk.inferred {
    border-bottom-style: dashed;
}

.skeletons {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.pager {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border-top: 1px solid var(--border);
}

.sql-line {
    display: block;
    padding: 8px 12px 10px;
    border-top: 1px solid var(--border);
    color: var(--faint);
    font-size: 11.5px;
    word-break: break-all;
}

.row-check {
    width: 34px;
    padding-right: 0 !important;
    cursor: default;
}

.row-check input {
    display: block;
    accent-color: var(--accent);
    cursor: pointer;
}

.data-table.cells tbody tr.checked td {
    background: var(--accent-soft);
}

.select-all-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 4px 8px;
    padding: 7px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--text);
    font-size: 13px;
}

.select-all-bar .link-btn {
    padding: 2px 6px;
    color: var(--accent-text);
    font-weight: 600;
}

.selection {
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 600;
}

.detail {
    width: 380px;
    flex-shrink: 0;
    position: sticky;
    top: 16px;
}

.detail-body {
    max-height: calc(100vh - 340px);
}

dl {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
    gap: 8px 12px;
    margin: 0;
    font-size: 13px;
}

dt {
    color: var(--muted);
    overflow-wrap: anywhere;
}

dt .faint {
    display: block;
    font-size: 11px;
}

dd {
    margin: 0;
    font-family: var(--mono);
    font-size: 12.5px;
    overflow-wrap: anywhere;
}

.section-title {
    margin-top: 18px;
}

.reference {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 8px;
    border-radius: var(--radius-sm);
    color: var(--text-2);
}

.reference:hover {
    background: var(--hover);
    text-decoration: none;
}

.edit {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.field-label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

.field-label .faint {
    font-weight: 400;
}

.field-row {
    display: flex;
    align-items: center;
    gap: 10px;
}

.field-row .input {
    flex: 1;
    min-width: 0;
}

.field-hint {
    margin-top: -2px;
    color: var(--muted);
    font-size: 11.5px;
}

.form-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
}

.after-save {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-right: auto;
    font-size: 12.5px;
}

.column-name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    color: var(--text);
}

.two {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
}

.relations {
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 13px;
}

.relation {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.check {
    flex-wrap: nowrap;
    gap: 10px;
}

.check-name {
    flex-shrink: 0;
    font-weight: 600;
}

.check-expression {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-2);
}

.generated-as {
    color: var(--accent-text);
}

@media (max-width: 1200px) {
    .pager .edit-hint {
        display: none;
    }

    .split {
        flex-direction: column;
        align-items: stretch;
    }

    .detail {
        position: fixed;
        top: 64px;
        right: 8px;
        bottom: 8px;
        z-index: 20;
        width: min(400px, calc(100vw - 16px));
        box-shadow: var(--shadow-lg);
    }

    .detail-body {
        max-height: calc(100vh - 140px);
    }

    .two {
        grid-template-columns: 1fr;
    }
}

@media (width <= 900px) {
    .head {
        flex-wrap: wrap;
    }

    .head .spacer {
        display: none;
    }

    .head-text {
        flex: 1;
    }

    .head .segmented {
        flex: 1 1 100%;
    }

    .head .segmented button {
        flex: 1;
        justify-content: center;
    }

    .filter {
        flex: 1 1 100%;
        flex-wrap: wrap;
    }

    .filter .select {
        flex: 1 1 120px;
    }

    .filter .value {
        flex: 1 1 140px;
        width: auto;
        min-width: 0;
    }

    .pager {
        flex-wrap: wrap;
    }

    .detail {
        top: 64px;
        right: 0;
        bottom: 0;
        width: min(420px, 100vw);
        border-radius: var(--radius) 0 0 var(--radius);
    }
}
.data-table .grip-cell {
    width: 28px;
    padding-right: 0;
    color: var(--faint);
    cursor: grab;
}

.data-table .grip-cell.fixed {
    cursor: default;
}

.grip-cell .disabled {
    opacity: 0.35;
}

tr.moving td {
    opacity: 0.45;
}

tr.drop-above td {
    box-shadow: inset 0 2px 0 var(--accent);
}

tr.drop-below td {
    box-shadow: inset 0 -2px 0 var(--accent);
}

.rename {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.nowrap {
    white-space: nowrap;
}

.structure-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
}

.row-actions {
    position: sticky;
    right: 0;
    width: 80px;
    background: var(--surface);
    text-align: right;
    white-space: nowrap;
}

.column-type {
    white-space: nowrap;
}

.spinner {
    width: 14px;
    height: 14px;
    border: 2px solid var(--accent-soft);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.preview {
    position: fixed;
    z-index: 40;
    display: flex;
    flex-direction: column;
    width: 340px;
    max-height: 340px;
    box-shadow: var(--shadow-lg);
}

.preview::before {
    position: absolute;
    inset: -8px;
    z-index: -1;
    content: '';
}

.preview-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    border-bottom: 1px solid var(--border);
    font-size: 12px;
    font-weight: 600;
}

.small-btn {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
}

.preview-body {
    min-height: 0;
    overflow: auto;
    padding: 8px 12px;
    user-select: text;
}
.cell-editor {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: -6px -8px;
}

.cell-input {
    flex: 1;
    min-width: 80px;
    height: 28px;
    padding: 0 8px;
    border: 1.5px solid var(--accent);
    border-radius: 6px;
    background: var(--surface);
    font-family: var(--mono);
    font-size: 12.5px;
    box-shadow: 0 0 0 3px var(--accent-soft);
    outline: none;
}

.cell-select {
    position: relative;
    display: flex;
    flex: 1;
    align-items: center;
}

.cell-select .cell-input {
    width: 100%;
    padding-right: 26px;
    appearance: none;
}

.cell-select .chevron {
    position: absolute;
    right: 8px;
    color: var(--muted);
    pointer-events: none;
}

.null-button {
    height: 24px;
    padding: 0 6px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--subtle);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
}

.null-button:hover {
    color: var(--text);
}

td.cursor {
    box-shadow: inset 0 0 0 2px var(--accent);
}

.table-scroll:focus {
    outline: none;
}

.copy-wrap {
    position: relative;
}

.copy-menu {
    position: absolute;
    right: 0;
    top: 38px;
    z-index: 30;
    display: flex;
    flex-direction: column;
    min-width: 230px;
    padding: 4px;
    box-shadow: var(--shadow-lg);
}

.copy-menu button {
    padding: 8px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
}

.copy-menu button:hover {
    background: var(--hover);
    color: var(--text);
}

.bulk-fields {
    display: flex;
    gap: 10px;
}

.bulk-fields .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.bulk-fields .field.grow {
    flex: 1;
}

.bulk-fields .label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-2);
}

td.editing {
    overflow: visible;
}

td.saving {
    opacity: 0.55;
}

td.flash {
    animation: saved 1.2s ease-out;
}

td.failed {
    box-shadow: inset 0 0 0 1.5px var(--error);
}

@keyframes saved {
    from {
        background: var(--success-soft);
    }

    to {
        background: transparent;
    }
}

.edit-hint {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-right: 8px;
    font-size: 12px;
}

.toast {
    position: fixed;
    bottom: 20px;
    left: 50%;
    z-index: 45;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(640px, calc(100vw - 32px));
    padding: 10px 10px 10px 14px;
    transform: translateX(-50%);
    box-shadow: var(--shadow-lg);
}

.toast.success .toast-icon {
    color: var(--success);
}

.toast.error {
    border-color: var(--error);
}

.toast.error .toast-icon {
    color: var(--error);
}

.toast-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.toast-sql {
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.toast-enter-active,
.toast-leave-active {
    transition: opacity 0.15s, transform 0.15s;
}

.toast-enter-from,
.toast-leave-to {
    opacity: 0;
    transform: translate(-50%, 8px);
}
.relation-graph-card {
    overflow: hidden;
}

.relation-canvas {
    height: 420px;
    background: var(--bg);
}

.relation-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 16px;
}

.relation-row + .relation-row {
    border-top: 1px solid var(--border);
}

.relation-flow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.pill {
    padding: 3px 9px;
    border-radius: 7px;
    font-family: var(--mono);
    font-size: 12.5px;
}

.pill.local {
    background: var(--subtle);
    color: var(--text);
}

.pill.target {
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
}

.pill.target:hover {
    text-decoration: none;
    box-shadow: 0 0 0 1px var(--accent);
}

.relation-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.empty-state.compact {
    padding: 20px;
}
</style>
