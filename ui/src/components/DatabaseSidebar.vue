<script setup lang="ts">
import {
    ArrowDown,
    ArrowUp,
    ArrowUpDown,
    Check,
    ChevronDown,
    ChevronRight,
    Database,
    Ellipsis,
    Folder,
    FolderMinus,
    FolderOpen,
    FolderPlus,
    PenLine,
    Pin,
    PinOff,
    Plus,
    RefreshCw,
    Search,
    Trash2,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Connection, DatabaseSummary } from '../api'
import { bytes } from '../format'
import { groupPrefix, type SidebarEntry } from '../grouping'
import {
    addGroup,
    buildSidebar,
    deleteGroup,
    groupOf,
    manualLayout,
    moveGroup,
    moveToGroup,
    orderKey,
    pin,
    pinAt,
    placeInGroup,
    placeInList,
    prefixKey,
    removeFromGroups,
    renameGroup,
    shiftGroup,
    unpin,
    type SidebarLayout,
    type SidebarSort,
} from '../sidebarLayout'
import { loadDatabases, loadSidebar, markOpened, saveSidebar, sidebarOf, state } from '../state'

const props = defineProps<{
    connection: Connection
    database: string | null
}>()

const emit = defineEmits<{
    create: []
}>()

type Drag =
    | {
        type: 'database'
        name: string
    }
    | {
        type: 'group'
        id: string
    }
    | {
        type: 'prefix'
        prefix: string
    }

type Siblings = {
    kind: 'pinned' | 'group' | 'list'
    groupId: string
    names: string[]
}

type Menu =
    | {
        kind: 'database'
        name: string
    }
    | {
        kind: 'group'
        id: string
    }
    | {
        kind: 'prefix'
        prefix: string
    }
    | {
        kind: 'sort'
    }

type Editing = {
    id: string | null
    name: string
    databases: string[]
}

const sortOptions: Array<{
    sort: SidebarSort
    label: string
}> = [
    {
        sort: 'name',
        label: 'Name',
    },
    {
        sort: 'size',
        label: 'Size',
    },
    {
        sort: 'recent',
        label: 'Recently opened',
    },
    {
        sort: 'manual',
        label: 'Custom order',
    },
]

const newId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

const filter = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
const nameInput = ref<HTMLInputElement | null>(null)
const menuElement = ref<HTMLElement | null>(null)
const showSystem = ref(false)
const drag = ref<Drag | null>(null)
const dropTarget = ref<string | null>(null)
const dropAfter = ref(false)
const menu = ref<Menu | null>(null)
const menuPosition = ref({
    left: 0,
    top: 0,
})
const editing = ref<Editing | null>(null)
const id = computed(() => props.connection.id)
const layout = computed(() => sidebarOf(id.value))
const databases = computed(() => state.databases[id.value] ?? [])
const matching = computed(() => databases.value.filter((item) => item.name.toLowerCase()
    .includes(filter.value.toLowerCase())))
const userDatabases = computed(() => matching.value.filter((item) => ! item.system))
const systemDatabases = computed(() => matching.value.filter((item) => item.system))
const view = computed(() => buildSidebar(userDatabases.value, layout.value))
const filtering = computed(() => filter.value !== '')
const visibleGroups = computed(() => view.value.groups
    .filter((custom) => ! filtering.value || custom.databases.length > 0))
const organized = computed(() => layout.value.pinned.length > 0 || layout.value.groups.length > 0)
const draggingDatabase = computed(() => drag.value?.type === 'database')
const pinZone = computed(() => draggingDatabase.value && view.value.pinned.length === 0)
const sortTitle = computed(() => `Sorted by ${(sortOptions.find((option) => option.sort === layout.value.sort)
    ?.label ?? 'Name').toLowerCase()}`)
const address = computed(() => props.connection.engine === 'sqlite'
    ? props.connection.host
    : `${props.connection.host}:${props.connection.port}`)

const setNameInput = (element: unknown): void => {
    if (element instanceof HTMLInputElement) {
        nameInput.value = element
    }
}

const memberLabel = (prefix: string, name: string): string => name.startsWith(`${prefix}_`)
    ? name.slice(prefix.length)
    : name

const entryKey = (entry: SidebarEntry<DatabaseSummary>): string => entry.kind === 'group'
    ? `group:${entry.prefix}`
    : entry.database.name

const openKey = computed(() => `strata.groups.${id.value}`)
const closedKey = computed(() => `strata.closed-groups.${id.value}`)
const openPrefixes = ref(new Set<string>())
const closedGroups = ref(new Set<string>())

const readSet = (key: string): Set<string> => {
    try {
        return new Set(JSON.parse(window.localStorage.getItem(key) ?? '[]') as string[])
    } catch {
        return new Set()
    }
}

const writeSet = (key: string, value: Set<string>): void => {
    try {
        window.localStorage.setItem(key, JSON.stringify([...value]))
    } catch {
        return
    }
}

const isPrefixOpen = (prefix: string): boolean => filtering.value || openPrefixes.value.has(prefix)

const isGroupOpen = (groupId: string): boolean => filtering.value || ! closedGroups.value.has(groupId)

const togglePrefix = (prefix: string): void => {
    const next = new Set(openPrefixes.value)

    if (isPrefixOpen(prefix)) {
        next.delete(prefix)
    } else {
        next.add(prefix)
    }

    openPrefixes.value = next
    writeSet(openKey.value, next)
}

const toggleGroup = (groupId: string): void => {
    const next = new Set(closedGroups.value)

    if (next.has(groupId)) {
        next.delete(groupId)
    } else {
        next.add(groupId)
    }

    closedGroups.value = next
    writeSet(closedKey.value, next)
}

watch(id, async (connection) => {
    openPrefixes.value = readSet(openKey.value)
    closedGroups.value = readSet(closedKey.value)
    filter.value = ''

    if (state.sidebars[connection] === undefined) {
        await loadSidebar(connection)
    }
}, {
    immediate: true,
})

watch([() => props.database, view], ([name]) => {
    if (name === null) {
        return
    }

    const custom = view.value.groups.find((item) => item.databases.some((member) => member.name === name))

    if (custom !== undefined && closedGroups.value.has(custom.group.id)) {
        const next = new Set(closedGroups.value)
        next.delete(custom.group.id)
        closedGroups.value = next
    }

    const prefixed = view.value.rest.find((entry) => entry.kind === 'group'
        && entry.databases.some((member) => member.name === name))

    if (prefixed !== undefined && prefixed.kind === 'group' && ! openPrefixes.value.has(prefixed.prefix)) {
        openPrefixes.value = new Set([...openPrefixes.value, prefixed.prefix])
    }
}, {
    immediate: true,
})

watch(() => [id.value, props.database] as const, ([connection, name]) => {
    if (name !== null) {
        void markOpened(connection, name)
    }
}, {
    immediate: true,
})

const save = (next: SidebarLayout): Promise<void> => saveSidebar(id.value, next)

const closeMenu = (): void => {
    menu.value = null
}

const openMenu = async (event: MouseEvent, next: Menu): Promise<void> => {
    const button = event.currentTarget as HTMLElement
    const rect = button.getBoundingClientRect()
    menu.value = next
    menuPosition.value = {
        left: rect.right,
        top: rect.bottom + 4,
    }
    await nextTick()
    const element = menuElement.value

    if (element === null) {
        return
    }

    const width = element.offsetWidth
    const height = element.offsetHeight
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8)
    const top = rect.bottom + 4 + height > window.innerHeight - 8
        ? Math.max(8, rect.top - 4 - height)
        : rect.bottom + 4
    menuPosition.value = {
        left,
        top,
    }
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

const keyOf = (value: Menu): string => {
    if (value.kind === 'database') {
        return `database:${value.name}`
    }

    if (value.kind === 'group') {
        return `group:${value.id}`
    }

    return value.kind === 'prefix' ? `prefix:${value.prefix}` : 'sort'
}

const menuKey = computed(() => menu.value === null ? null : keyOf(menu.value))

const toggleMenu = (event: MouseEvent, next: Menu): void => {
    if (menuKey.value === keyOf(next)) {
        closeMenu()

        return
    }

    void openMenu(event, next)
}

const onDocumentDown = (event: MouseEvent): void => {
    if (menu.value === null) {
        return
    }

    const target = event.target as HTMLElement

    if (menuElement.value?.contains(target) !== true && target.closest('.menu-trigger') === null) {
        closeMenu()
    }
}

const onMenuKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
        closeMenu()

        return
    }

    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
        return
    }

    event.preventDefault()
    const items = [...menuElement.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]
    next?.focus()
}

onMounted(() => {
    document.addEventListener('mousedown', onDocumentDown)
    window.addEventListener('resize', closeMenu)
})

onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onDocumentDown)
    window.removeEventListener('resize', closeMenu)
})

const menuDatabase = computed(() => menu.value?.kind === 'database' ? menu.value.name : null)
const menuGroup = computed(() => {
    const current = menu.value

    return current?.kind === 'group' ? layout.value.groups.find((group) => group.id === current.id) ?? null : null
})
const menuGroupIndex = computed(() => menuGroup.value === null
    ? -1
    : layout.value.groups.findIndex((group) => group.id === menuGroup.value?.id))
const menuItemKey = computed(() => {
    if (menu.value?.kind === 'database') {
        return menu.value.name
    }

    return menu.value?.kind === 'prefix' ? prefixKey(menu.value.prefix) : null
})
const menuSiblings = computed(() => menuItemKey.value === null ? null : siblingsOf(menuItemKey.value))
const menuIndex = computed(() => menuItemKey.value === null
    ? -1
    : menuSiblings.value?.names.indexOf(menuItemKey.value) ?? -1)
const menuIsPinned = computed(() => menuSiblings.value?.kind === 'pinned')
const menuIsLast = computed(() => menuIndex.value === (menuSiblings.value?.names.length ?? 0) - 1)
const menuDatabaseGroup = computed(() => menuDatabase.value === null ? null : groupOf(layout.value, menuDatabase.value))

const run = (next: SidebarLayout): void => {
    closeMenu()
    void save(next)
}

const startEditing = async (value: Editing): Promise<void> => {
    closeMenu()
    editing.value = value
    await nextTick()
    nameInput.value?.focus()
    nameInput.value?.select()
}

const newGroup = (databases: string[] = []): Promise<void> => startEditing({
    id: null,
    name: databases.length === 0 ? 'New group' : groupPrefix(databases[0]),
    databases,
})

const keepPrefix = (prefix: string): void => {
    const entry = view.value.rest.find((item) => item.kind === 'group' && item.prefix === prefix)

    if (entry === undefined || entry.kind !== 'group') {
        closeMenu()

        return
    }

    run(addGroup(layout.value, {
        id: newId(),
        name: prefix,
        databases: entry.databases.map((member) => member.name),
    }))
}

const commitEditing = (): void => {
    const current = editing.value

    if (current === null) {
        return
    }

    editing.value = null
    const name = current.name.trim().slice(0, 60)

    if (name === '') {
        return
    }

    if (current.id !== null) {
        void save(renameGroup(layout.value, current.id, name))

        return
    }

    void save(addGroup(layout.value, {
        id: newId(),
        name,
        databases: current.databases,
    }))
}

const cancelEditing = (): void => {
    editing.value = null
}

const setSort = (sort: SidebarSort): void => run(sort === 'manual'
    ? manualLayout(layout.value, full.value)
    : {
        ...layout.value,
        sort,
    })

const siblingsOf = (key: string): Siblings => {
    const current = full.value
    const names = (items: DatabaseSummary[]): string[] => items.map((item) => item.name)

    if (current.pinned.some((item) => item.name === key)) {
        return {
            kind: 'pinned',
            groupId: '',
            names: names(current.pinned),
        }
    }

    const custom = current.groups.find((item) => item.databases.some((member) => member.name === key))

    if (custom !== undefined) {
        return {
            kind: 'group',
            groupId: custom.group.id,
            names: names(custom.databases),
        }
    }

    const prefixed = current.rest.find((entry) => entry.kind === 'group'
        && entry.databases.some((member) => member.name === key))

    return {
        kind: 'list',
        groupId: '',
        names: prefixed?.kind === 'group' ? names(prefixed.databases) : current.rest.map(orderKey),
    }
}

const shift = (key: string, delta: number): void => {
    const siblings = siblingsOf(key)
    const target = siblings.names[siblings.names.indexOf(key) + delta]

    if (target === undefined) {
        closeMenu()

        return
    }

    if (siblings.kind === 'pinned') {
        run(pinAt(layout.value, key, target, delta > 0))

        return
    }

    run(siblings.kind === 'group'
        ? placeInGroup(ordered(), key, siblings.groupId, target, delta > 0)
        : placeInList(ordered(), key, target, delta > 0))
}

const full = computed(() => buildSidebar(databases.value.filter((item) => ! item.system), layout.value))
const ordered = (): SidebarLayout => manualLayout(layout.value, full.value)

const dragLabel = (value: Drag): string => {
    if (value.type === 'group') {
        return value.id
    }

    return value.type === 'prefix' ? value.prefix : value.name
}

const onDragStart = (event: DragEvent, value: Drag): void => {
    if (event.dataTransfer === null) {
        return
    }

    event.stopPropagation()
    closeMenu()
    drag.value = value
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', dragLabel(value))
}

const onDragEnd = (): void => {
    drag.value = null
    dropTarget.value = null
}

const prefixMembers = (prefix: string): string[] => {
    const entry = view.value.rest.find((item) => item.kind === 'group' && item.prefix === prefix)

    return entry?.kind === 'group' ? entry.databases.map((member) => member.name) : []
}

const prefixOfMember = (name: string): string | null => {
    const entry = full.value.rest.find((item) => item.kind === 'group'
        && item.databases.some((member) => member.name === name))

    return entry?.kind === 'group' ? entry.prefix : null
}

const rest = (target: string, kind: string): string => target.slice(kind.length + 1)

const memberOf = (target: string): {
    groupId: string
    name: string
} => {
    const member = rest(target, 'member')
    const separator = member.indexOf(':')

    return {
        groupId: member.slice(0, separator),
        name: member.slice(separator + 1),
    }
}

const acceptsDatabase = (name: string, target: string): boolean => {
    if (target === 'pinned') {
        return ! layout.value.pinned.includes(name)
    }

    if (target === 'rest') {
        return groupOf(layout.value, name) !== null || layout.value.pinned.includes(name)
    }

    if (target.startsWith('pinned:')) {
        return rest(target, 'pinned') !== name
    }

    if (target.startsWith('group:')) {
        return groupOf(layout.value, name)?.id !== rest(target, 'group')
    }

    if (target.startsWith('member:')) {
        return memberOf(target).name !== name
    }

    if (target.startsWith('prefix:')) {
        return ! prefixMembers(rest(target, 'prefix')).includes(name)
    }

    if (target.startsWith('list:')) {
        const key = rest(target, 'list')
        const owner = prefixOfMember(key)

        if (key === name || (key.endsWith('_*') && prefixMembers(key.slice(0, -2)).includes(name))) {
            return false
        }

        return owner === null || owner === groupPrefix(name)
    }

    return false
}

const accepts = (target: string): boolean => {
    const current = drag.value

    if (current === null) {
        return false
    }

    if (current.type === 'group') {
        return target.startsWith('section:') && rest(target, 'section') !== current.id
    }

    if (current.type === 'prefix') {
        const key = rest(target, 'list')

        return target.startsWith('list:') && key !== prefixKey(current.prefix) && prefixOfMember(key) === null
    }

    return acceptsDatabase(current.name, target)
}

const position = (event: DragEvent): number => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()

    return rect.height === 0 ? 0.5 : (event.clientY - rect.top) / rect.height
}

const onDragOver = (event: DragEvent, target: string, line = false): void => {
    if (! accepts(target)) {
        return
    }

    event.preventDefault()
    event.stopPropagation()

    if (event.dataTransfer !== null) {
        event.dataTransfer.dropEffect = 'move'
    }

    dropTarget.value = target
    dropAfter.value = line && position(event) >= 0.5
}

const onPrefixHeaderOver = (event: DragEvent, prefix: string): void => {
    const at = position(event)

    if (at < 0.3 || (at > 0.7 && ! isPrefixOpen(prefix))) {
        return
    }

    onDragOver(event, `prefix:${prefix}`)
}

const onListOver = (event: DragEvent): void => {
    if (! event.defaultPrevented) {
        dropTarget.value = null
    }
}

const onDragLeave = (event: DragEvent): void => {
    const related = event.relatedTarget as HTMLElement | null

    if (! (event.currentTarget as HTMLElement).contains(related)) {
        dropTarget.value = null
    }
}

const lineAt = (target: string): Record<string, boolean> => ({
    'drop-before': dropTarget.value === target && ! dropAfter.value,
    'drop-after': dropTarget.value === target && dropAfter.value,
})

const databaseDrop = (name: string, target: string, after: boolean): SidebarLayout => {
    if (target === 'pinned') {
        return pin(layout.value, name)
    }

    if (target === 'rest') {
        return unpin(removeFromGroups(layout.value, name), name)
    }

    if (target.startsWith('pinned:')) {
        return pinAt(layout.value, name, rest(target, 'pinned'), after)
    }

    if (target.startsWith('group:')) {
        return moveToGroup(layout.value, name, rest(target, 'group'))
    }

    if (target.startsWith('member:')) {
        const member = memberOf(target)

        return placeInGroup(ordered(), name, member.groupId, member.name, after)
    }

    if (target.startsWith('prefix:')) {
        const prefix = rest(target, 'prefix')

        return addGroup(layout.value, {
            id: newId(),
            name: prefix,
            databases: [...prefixMembers(prefix), name],
        })
    }

    return placeInList(ordered(), name, rest(target, 'list'), after)
}

const onDrop = (event: DragEvent): void => {
    const current = drag.value
    const target = dropTarget.value
    const after = dropAfter.value

    if (current === null || target === null || ! accepts(target)) {
        return
    }

    event.preventDefault()
    onDragEnd()

    if (current.type === 'group') {
        void save(moveGroup(layout.value, current.id, rest(target, 'section'), after))

        return
    }

    if (current.type === 'prefix') {
        void save(placeInList(ordered(), prefixKey(current.prefix), rest(target, 'list'), after))

        return
    }

    void save(databaseDrop(current.name, target, after))
}

const keyLabel = (key: string): string => key.endsWith('_*') ? `the ${key.slice(0, -2)} group` : key

const dropLabel = computed((): string | null => {
    const current = drag.value
    const target = dropTarget.value

    if (current === null) {
        return null
    }

    if (target === null) {
        if (current.type === 'group') {
            return 'Drop above or below another group'
        }

        return current.type === 'prefix'
            ? 'Drop above or below a database'
            : 'Drop between databases to reorder, on a folder to group them'
    }

    const where = dropAfter.value ? 'below' : 'above'
    const groupName = (groupId: string): string => layout.value.groups
        .find((group) => group.id === groupId)?.name ?? ''
    const reorder = layout.value.sort === 'manual' ? '' : ' (custom order)'

    if (current.type === 'group') {
        return `Put the group ${where} ${groupName(rest(target, 'section'))}`
    }

    const moved = current.type === 'prefix' ? `the ${current.prefix} group` : current.name

    if (target.startsWith('list:')) {
        return `Put ${moved} ${where} ${keyLabel(rest(target, 'list'))}${reorder}`
    }

    if (target.startsWith('member:')) {
        const member = memberOf(target)

        return `Put ${moved} ${where} ${member.name} in ${groupName(member.groupId)}`
    }

    if (target === 'pinned') {
        return `Pin ${moved}`
    }

    if (target.startsWith('pinned:')) {
        return `Pin ${moved} ${where} ${rest(target, 'pinned')}`
    }

    if (target.startsWith('group:')) {
        return `Move ${moved} to ${groupName(rest(target, 'group'))}`
    }

    if (target.startsWith('prefix:')) {
        return `Make a group ${rest(target, 'prefix')} with ${moved}`
    }

    return `Take ${moved} out of pinned and groups`
})

const databaseLink = (name: string): string => `/c/${encodeURIComponent(id.value)}/db/${encodeURIComponent(name)}`

defineExpose({
    focusSearch: () => searchInput.value?.focus(),
})
</script>

<template>
    <div class="sidebar-head">
        <h2>Databases</h2>
        <span class="count">{{ userDatabases.length }}</span>
        <span class="spacer" />
        <button
            class="btn ghost icon-only small menu-trigger"
            :class="{ active: layout.sort !== 'name' }"
            :title="sortTitle"
            :aria-label="sortTitle"
            aria-haspopup="menu"
            :aria-expanded="menuKey === 'sort'"
            @click="toggleMenu($event, { kind: 'sort' })"
        >
            <ArrowUpDown class="icon-sm" />
        </button>
        <button class="btn ghost icon-only small" title="New group" aria-label="New group" @click="newGroup()">
            <FolderPlus class="icon-sm" />
        </button>
        <button class="btn ghost icon-only small" title="Reload" aria-label="Reload" @click="loadDatabases(id)">
            <RefreshCw class="icon-sm" />
        </button>
    </div>
    <div class="sidebar-connection">
        <span class="mono faint">
            {{ address }}
            <template v-if="connection.via !== null">· SSH</template>
        </span>
        <span class="badge" :class="connection.mode === 'readOnly' ? '' : 'warning'">
            {{ connection.mode === 'readOnly' ? 'Read-only' : 'Read-write' }}
        </span>
    </div>
    <button v-if="connection.mode === 'readWrite'" class="btn new-db" @click="emit('create')">
        <Plus class="icon-sm" />New database
    </button>
    <label class="search-field sidebar-search">
        <Search class="icon-sm icon" />
        <input ref="searchInput" v-model="filter" class="input" placeholder="Find database">
        <span v-if="filter === ''" class="kbd">/</span>
    </label>
    <p v-if="state.sidebarError" class="sidebar-error" role="alert">{{ state.sidebarError }}</p>
    <nav
        class="db-list scroll"
        :class="{ dragging: drag !== null }"
        @scroll="closeMenu"
        @dragover="onListOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
    >
        <section
            v-if="view.pinned.length > 0"
            class="section"
            :class="{ 'drop-active': dropTarget === 'pinned' }"
            @dragover="onDragOver($event, 'pinned')"
        >
            <div class="section-label"><Pin class="icon-xs" />Pinned</div>
            <div
                v-for="pinnedItem in view.pinned"
                :key="`pinned:${pinnedItem.name}`"
                class="db-row"
                :class="[{ active: pinnedItem.name === props.database }, lineAt(`pinned:${pinnedItem.name}`)]"
                draggable="true"
                @dragstart="onDragStart($event, { type: 'database', name: pinnedItem.name })"
                @dragend="onDragEnd"
                @dragover="onDragOver($event, `pinned:${pinnedItem.name}`, true)"
            >
                <RouterLink :to="databaseLink(pinnedItem.name)" class="db-item">
                    <span class="db-icon pinned-icon"><Database class="icon-sm" /></span>
                    <span class="db-name" :title="pinnedItem.name">{{ pinnedItem.name }}</span>
                    <span v-if="pinnedItem.writable" class="writable-dot" title="Writable" />
                    <span class="db-size">{{ bytes(pinnedItem.sizeBytes) }}</span>
                </RouterLink>
                <button
                    class="row-menu menu-trigger"
                    :aria-label="`Options for ${pinnedItem.name}`"
                    aria-haspopup="menu"
                    :aria-expanded="menuKey === `database:${pinnedItem.name}`"
                    @click="toggleMenu($event, { kind: 'database', name: pinnedItem.name })"
                >
                    <Ellipsis class="icon-sm" />
                </button>
            </div>
        </section>

        <section
            v-for="custom in visibleGroups"
            :key="custom.group.id"
            class="custom-group"
            :class="lineAt(`section:${custom.group.id}`)"
            @dragover="onDragOver($event, `section:${custom.group.id}`, true)"
        >
            <div
                class="db-row group-row"
                :class="{
                    current: custom.databases.some((member) => member.name === props.database),
                    'drop-active': dropTarget === `group:${custom.group.id}`,
                }"
                :draggable="editing?.id !== custom.group.id"
                @dragstart="onDragStart($event, { type: 'group', id: custom.group.id })"
                @dragend="onDragEnd"
                @dragover="onDragOver($event, `group:${custom.group.id}`)"
            >
                <form
                    v-if="editing?.id === custom.group.id"
                    class="name-form"
                    @submit.prevent="commitEditing"
                >
                    <FolderOpen class="icon-sm group-glyph" />
                    <input
                        :ref="setNameInput"
                        v-model="editing.name"
                        class="input name-input"
                        maxlength="60"
                        aria-label="Group name"
                        @blur="commitEditing"
                        @keydown.esc.prevent="cancelEditing"
                    >
                </form>
                <template v-else>
                    <button
                        class="db-group"
                        :aria-expanded="isGroupOpen(custom.group.id)"
                        @click="toggleGroup(custom.group.id)"
                    >
                        <ChevronDown v-if="isGroupOpen(custom.group.id)" class="icon-sm chevron" />
                        <ChevronRight v-else class="icon-sm chevron" />
                        <span class="db-icon custom-icon">
                            <FolderOpen v-if="isGroupOpen(custom.group.id)" class="icon-sm" />
                            <Folder v-else class="icon-sm" />
                        </span>
                        <span class="db-name" :title="custom.group.name">{{ custom.group.name }}</span>
                        <span class="count">{{ custom.databases.length }}</span>
                        <span class="db-size">{{ bytes(custom.sizeBytes) }}</span>
                    </button>
                    <button
                        class="row-menu menu-trigger"
                        :aria-label="`Options for group ${custom.group.name}`"
                        aria-haspopup="menu"
                        :aria-expanded="menuKey === `group:${custom.group.id}`"
                        @click="toggleMenu($event, { kind: 'group', id: custom.group.id })"
                    >
                        <Ellipsis class="icon-sm" />
                    </button>
                </template>
            </div>
            <div
                v-if="isGroupOpen(custom.group.id)"
                class="group-members"
                @dragover="onDragOver($event, `group:${custom.group.id}`)"
            >
                <div
                    v-for="member in custom.databases"
                    :key="member.name"
                    class="db-row nested"
                    :class="[
                        { active: member.name === props.database },
                        lineAt(`member:${custom.group.id}:${member.name}`),
                    ]"
                    draggable="true"
                    @dragstart="onDragStart($event, { type: 'database', name: member.name })"
                    @dragend="onDragEnd"
                    @dragover="onDragOver($event, `member:${custom.group.id}:${member.name}`, true)"
                >
                    <RouterLink :to="databaseLink(member.name)" class="db-item">
                        <span class="db-icon"><Database class="icon-sm" /></span>
                        <span class="db-name" :title="member.name">{{ member.name }}</span>
                        <span v-if="member.writable" class="writable-dot" title="Writable" />
                        <span class="db-size">{{ bytes(member.sizeBytes) }}</span>
                    </RouterLink>
                    <button
                        class="row-menu menu-trigger"
                        :aria-label="`Options for ${member.name}`"
                        aria-haspopup="menu"
                        :aria-expanded="menuKey === `database:${member.name}`"
                        @click="toggleMenu($event, { kind: 'database', name: member.name })"
                    >
                        <Ellipsis class="icon-sm" />
                    </button>
                </div>
                <p v-if="custom.databases.length === 0" class="drop-hint">
                    Drag databases here or use <Ellipsis class="icon-xs inline" /> › Move to group
                </p>
            </div>
        </section>

        <form v-if="editing && editing.id === null" class="db-row group-row name-form" @submit.prevent="commitEditing">
            <FolderPlus class="icon-sm group-glyph" />
            <input
                :ref="setNameInput"
                v-model="editing.name"
                class="input name-input"
                maxlength="60"
                aria-label="Name of the new group"
                @blur="commitEditing"
                @keydown.esc.prevent="cancelEditing"
            >
        </form>

        <section
            class="rest"
            :class="{ 'drop-active': dropTarget === 'rest' }"
            @dragover="onDragOver($event, 'rest')"
        >
            <div v-if="organized && view.rest.length > 0" class="section-label">Other databases</div>
            <template v-for="entry in view.rest" :key="entryKey(entry)">
                <div
                    v-if="entry.kind === 'database'"
                    class="db-row"
                    :class="[{ active: entry.database.name === props.database }, lineAt(`list:${entry.database.name}`)]"
                    draggable="true"
                    @dragstart="onDragStart($event, { type: 'database', name: entry.database.name })"
                    @dragend="onDragEnd"
                    @dragover="onDragOver($event, `list:${entry.database.name}`, true)"
                >
                    <RouterLink :to="databaseLink(entry.database.name)" class="db-item">
                        <span class="db-icon"><Database class="icon-sm" /></span>
                        <span class="db-name" :title="entry.database.name">{{ entry.database.name }}</span>
                        <span v-if="entry.database.writable" class="writable-dot" title="Writable" />
                        <span class="db-size">{{ bytes(entry.database.sizeBytes) }}</span>
                    </RouterLink>
                    <button
                        class="row-menu menu-trigger"
                        :aria-label="`Options for ${entry.database.name}`"
                        aria-haspopup="menu"
                        :aria-expanded="menuKey === `database:${entry.database.name}`"
                        @click="toggleMenu($event, { kind: 'database', name: entry.database.name })"
                    >
                        <Ellipsis class="icon-sm" />
                    </button>
                </div>
                <div
                    v-else
                    class="prefix-group"
                    :class="lineAt(`list:${prefixKey(entry.prefix)}`)"
                    @dragover="onDragOver($event, `list:${prefixKey(entry.prefix)}`, true)"
                >
                    <div
                        class="db-row group-row"
                        :class="{
                            current: entry.databases.some((member) => member.name === props.database),
                            'drop-active': dropTarget === `prefix:${entry.prefix}`,
                        }"
                        draggable="true"
                        @dragstart="onDragStart($event, { type: 'prefix', prefix: entry.prefix })"
                        @dragend="onDragEnd"
                        @dragover="onPrefixHeaderOver($event, entry.prefix)"
                    >
                        <button
                            class="db-group"
                            :title="`${entry.databases.length} databases starting with ${entry.prefix}_`"
                            :aria-expanded="isPrefixOpen(entry.prefix)"
                            @click="togglePrefix(entry.prefix)"
                        >
                            <ChevronDown v-if="isPrefixOpen(entry.prefix)" class="icon-sm chevron" />
                            <ChevronRight v-else class="icon-sm chevron" />
                            <span class="db-icon group-icon">
                                <FolderOpen v-if="isPrefixOpen(entry.prefix)" class="icon-sm" />
                                <Folder v-else class="icon-sm" />
                            </span>
                            <span class="db-name">{{ entry.prefix }}</span>
                            <span class="count">{{ entry.databases.length }}</span>
                            <span class="db-size">{{ bytes(entry.sizeBytes) }}</span>
                        </button>
                        <button
                            class="row-menu menu-trigger"
                            :aria-label="`Options for databases starting with ${entry.prefix}_`"
                            aria-haspopup="menu"
                            :aria-expanded="menuKey === `prefix:${entry.prefix}`"
                            @click="toggleMenu($event, { kind: 'prefix', prefix: entry.prefix })"
                        >
                            <Ellipsis class="icon-sm" />
                        </button>
                    </div>
                    <div
                        v-if="isPrefixOpen(entry.prefix)"
                        class="group-members"
                        @dragover="onDragOver($event, `prefix:${entry.prefix}`)"
                    >
                        <div
                            v-for="member in entry.databases"
                            :key="member.name"
                            class="db-row nested"
                            :class="[{ active: member.name === props.database }, lineAt(`list:${member.name}`)]"
                            draggable="true"
                            @dragstart="onDragStart($event, { type: 'database', name: member.name })"
                            @dragend="onDragEnd"
                            @dragover="onDragOver($event, `list:${member.name}`, true)"
                        >
                            <RouterLink :to="databaseLink(member.name)" class="db-item">
                                <span class="db-icon"><Database class="icon-sm" /></span>
                                <span class="db-name" :title="member.name">
                                    {{ memberLabel(entry.prefix, member.name) }}
                                </span>
                                <span v-if="member.writable" class="writable-dot" title="Writable" />
                                <span class="db-size">{{ bytes(member.sizeBytes) }}</span>
                            </RouterLink>
                            <button
                                class="row-menu menu-trigger"
                                :aria-label="`Options for ${member.name}`"
                                aria-haspopup="menu"
                                :aria-expanded="menuKey === `database:${member.name}`"
                                @click="toggleMenu($event, { kind: 'database', name: member.name })"
                            >
                                <Ellipsis class="icon-sm" />
                            </button>
                        </div>
                    </div>
                </div>
            </template>
        </section>
        <p v-if="userDatabases.length === 0" class="faint empty-list">
            {{ filtering ? 'No database matches.' : 'No databases yet.' }}
        </p>
        <button v-if="systemDatabases.length > 0" class="system-toggle" @click="showSystem = ! showSystem">
            <ChevronDown v-if="showSystem" class="icon-sm" />
            <ChevronRight v-else class="icon-sm" />
            System databases
            <span class="count">{{ systemDatabases.length }}</span>
        </button>
        <template v-if="showSystem">
            <RouterLink
                v-for="systemItem in systemDatabases"
                :key="systemItem.name"
                :to="databaseLink(systemItem.name)"
                class="db-item system"
                :class="{ active: systemItem.name === props.database }"
            >
                <span class="db-icon"><Database class="icon-sm" /></span>
                <span class="db-name" :title="systemItem.name">{{ systemItem.name }}</span>
                <span class="db-size">{{ bytes(systemItem.sizeBytes) }}</span>
            </RouterLink>
        </template>
    </nav>
    <div v-if="drag" class="drag-footer">
        <div
            v-if="pinZone"
            class="pin-zone"
            :class="{ 'drop-active': dropTarget === 'pinned' }"
            @dragover="onDragOver($event, 'pinned')"
            @dragleave="onDragLeave"
            @drop="onDrop"
        >
            <Pin class="icon-sm" />Drop here to pin to the top
        </div>
        <p class="drop-status" role="status">{{ dropLabel }}</p>
    </div>

    <Teleport to="body">
        <div
            v-if="menu"
            ref="menuElement"
            class="sidebar-menu card"
            role="menu"
            :style="{ left: `${menuPosition.left}px`, top: `${menuPosition.top}px` }"
            @keydown="onMenuKey"
        >
            <template v-if="menu.kind === 'sort'">
                <span class="menu-label">Sort databases by</span>
                <button
                    v-for="option in sortOptions"
                    :key="option.sort"
                    role="menuitemradio"
                    :aria-checked="layout.sort === option.sort"
                    @click="setSort(option.sort)"
                >
                    <Check class="icon-sm" :class="{ hidden: layout.sort !== option.sort }" />{{ option.label }}
                </button>
                <span class="menu-note">
                    Drag a database between others or use Move up and Move down to set your own order.
                </span>
            </template>

            <template v-else-if="menu.kind === 'database' && menuDatabase">
                <span class="menu-label mono">{{ menuDatabase }}</span>
                <button v-if="! menuIsPinned" role="menuitem" @click="run(pin(layout, menuDatabase))">
                    <Pin class="icon-sm" />Pin to top
                </button>
                <button v-else role="menuitem" @click="run(unpin(layout, menuDatabase))">
                    <PinOff class="icon-sm" />Unpin
                </button>
                <button role="menuitem" :disabled="menuIndex <= 0" @click="shift(menuDatabase, -1)">
                    <ArrowUp class="icon-sm" />Move up
                </button>
                <button role="menuitem" :disabled="menuIsLast" @click="shift(menuDatabase, 1)">
                    <ArrowDown class="icon-sm" />Move down
                </button>
                <span class="menu-separator" />
                <span class="menu-label">Move to group</span>
                <button
                    v-for="group in layout.groups"
                    :key="group.id"
                    role="menuitemradio"
                    :aria-checked="menuDatabaseGroup?.id === group.id"
                    :disabled="menuDatabaseGroup?.id === group.id"
                    @click="run(moveToGroup(layout, menuDatabase, group.id))"
                >
                    <Check v-if="menuDatabaseGroup?.id === group.id" class="icon-sm" />
                    <Folder v-else class="icon-sm" />
                    <span class="item-name">{{ group.name }}</span>
                </button>
                <button role="menuitem" @click="newGroup([menuDatabase])">
                    <FolderPlus class="icon-sm" />New group…
                </button>
                <button
                    v-if="menuDatabaseGroup"
                    role="menuitem"
                    @click="run(removeFromGroups(layout, menuDatabase))"
                >
                    <FolderMinus class="icon-sm" />Remove from {{ menuDatabaseGroup.name }}
                </button>
            </template>

            <template v-else-if="menu.kind === 'group' && menuGroup">
                <span class="menu-label">{{ menuGroup.name }}</span>
                <button
                    role="menuitem"
                    @click="startEditing({ id: menuGroup.id, name: menuGroup.name, databases: [] })"
                >
                    <PenLine class="icon-sm" />Rename
                </button>
                <button
                    role="menuitem"
                    :disabled="menuGroupIndex === 0"
                    @click="run(shiftGroup(layout, menuGroup.id, -1))"
                >
                    <ArrowUp class="icon-sm" />Move up
                </button>
                <button
                    role="menuitem"
                    :disabled="menuGroupIndex === layout.groups.length - 1"
                    @click="run(shiftGroup(layout, menuGroup.id, 1))"
                >
                    <ArrowDown class="icon-sm" />Move down
                </button>
                <span class="menu-separator" />
                <button role="menuitem" class="danger-item" @click="run(deleteGroup(layout, menuGroup.id))">
                    <Trash2 class="icon-sm" />Remove group
                </button>
                <span class="menu-note">The databases stay; they go back to the list.</span>
            </template>

            <template v-else-if="menu.kind === 'prefix'">
                <span class="menu-label">{{ menu.prefix }}_*</span>
                <button role="menuitem" @click="keepPrefix(menu.prefix)">
                    <FolderPlus class="icon-sm" />Make it my group
                </button>
                <button role="menuitem" :disabled="menuIndex <= 0" @click="shift(prefixKey(menu.prefix), -1)">
                    <ArrowUp class="icon-sm" />Move up
                </button>
                <button role="menuitem" :disabled="menuIsLast" @click="shift(prefixKey(menu.prefix), 1)">
                    <ArrowDown class="icon-sm" />Move down
                </button>
                <span class="menu-note">You can then rename it, reorder it and add other databases.</span>
            </template>
        </div>
    </Teleport>
</template>

<style scoped>
.sidebar-head {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 14px 10px 10px 16px;
}

.sidebar-head h2 {
    margin-right: 4px;
    font-size: 14px;
    font-weight: 650;
}

.sidebar-head .btn.active {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.count {
    padding: 0 7px;
    border-radius: 999px;
    background: var(--subtle);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    line-height: 20px;
}

.btn.small {
    width: 28px;
    height: 28px;
}

.new-db {
    margin: 0 12px 10px;
}

.sidebar-search {
    margin: 0 12px 8px;
}

.sidebar-error {
    margin: 0 12px 8px;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    background: var(--error-soft);
    color: var(--error-text);
    font-size: 12px;
}

.db-list {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 4px 8px 16px;
}

.section,
.rest,
.custom-group,
.prefix-group {
    display: flex;
    flex-direction: column;
    gap: 1px;
    border-radius: var(--radius-sm);
}

.section {
    margin-bottom: 6px;
}

.rest {
    flex: 1 0 auto;
}

.section-label {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 8px 4px;
    color: var(--faint);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
}

.rest .section-label {
    margin-top: 6px;
}

.icon-xs {
    width: 12px;
    height: 12px;
}

.icon-xs.inline {
    vertical-align: -2px;
}

.db-row {
    position: relative;
    display: flex;
    align-items: center;
    border-radius: var(--radius-sm);
    color: var(--text-2);
}

.db-row:hover,
.db-row:focus-within {
    background: var(--hover);
}

.db-row.active {
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
}

.db-row.current .db-group {
    color: var(--accent-text);
    font-weight: 600;
}

.db-row[draggable='true'] {
    cursor: grab;
}

.custom-group,
.prefix-group {
    position: relative;
}

.drop-before::before,
.drop-after::after {
    content: '';
    position: absolute;
    left: 6px;
    right: 6px;
    z-index: 1;
    height: 2px;
    border-radius: 2px;
    background: var(--accent);
    pointer-events: none;
}

.drop-before::before {
    top: -2px;
}

.drop-after::after {
    bottom: -2px;
}

.drop-active,
.db-row.drop-active {
    background: var(--accent-soft);
    box-shadow: inset 0 0 0 1.5px var(--accent);
}

.db-item {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    gap: 10px;
    height: 36px;
    padding: 0 8px;
    border-radius: var(--radius-sm);
    color: inherit;
    font-size: 13.5px;
}

.db-item:hover {
    text-decoration: none;
}

.db-item.system {
    color: var(--muted);
}

.db-item.system:hover {
    background: var(--hover);
}

.db-item.system.active {
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
}

.db-icon {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    background: var(--subtle);
    color: var(--muted);
    flex-shrink: 0;
}

.db-row.active .db-icon,
.db-item.active .db-icon {
    background: var(--accent);
    color: #fff;
}

.pinned-icon {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.db-group {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    gap: 8px;
    height: 36px;
    padding: 0 8px 0 2px;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: inherit;
    font-size: 13.5px;
    text-align: left;
}

.db-group .chevron {
    flex-shrink: 0;
    color: var(--faint);
}

.group-icon {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.custom-icon {
    background: var(--accent-soft);
    color: var(--accent-text);
}

.group-members {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin-left: 13px;
    padding-left: 8px;
    border-left: 1px solid var(--border);
}

.db-row.nested .db-item {
    height: 32px;
    font-size: 13px;
}

.db-row.nested .db-icon {
    width: 20px;
    height: 20px;
}

.db-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.db-size {
    flex-shrink: 0;
    font-size: 11.5px;
    font-weight: 400;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
}

.writable-dot {
    width: 6px;
    height: 6px;
    flex-shrink: 0;
    border-radius: 50%;
    background: var(--warning);
}

.row-menu {
    position: absolute;
    top: 50%;
    right: 4px;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    padding: 0;
    transform: translateY(-50%);
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    opacity: 0;
}

.row-menu:hover {
    background: var(--subtle);
    color: var(--text);
}

.db-row:hover .row-menu,
.db-row:focus-within .row-menu,
.row-menu:focus-visible,
.row-menu[aria-expanded='true'] {
    opacity: 1;
}

.db-row:hover .db-size,
.db-row:focus-within .db-size,
.db-row:has(.row-menu[aria-expanded='true']) .db-size {
    visibility: hidden;
}

.dragging .row-menu {
    visibility: hidden;
}

.name-form {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 36px;
    padding: 0 4px 0 10px;
}

.db-list > .name-form {
    flex: none;
}

.group-glyph {
    flex-shrink: 0;
    color: var(--accent-text);
}

.name-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    padding: 0 8px;
    font-size: 13px;
}

.drop-hint {
    margin: 2px 0 4px;
    padding: 8px 10px;
    border: 1.5px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    color: var(--faint);
    font-size: 12px;
    line-height: 1.4;
}

.drag-footer {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px 12px;
    border-top: 1px solid var(--border);
    background: var(--surface);
}

.pin-zone {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px;
    border: 1.5px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 600;
}

.drop-status {
    margin: 0;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: 12px;
    font-weight: 600;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.system-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 10px;
    padding: 6px 8px;
    border: none;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
}

.empty-list {
    padding: 8px;
    margin: 0;
    font-size: 13px;
}

.sidebar-connection {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: -4px 12px 10px 16px;
    font-size: 12px;
}

.sidebar-connection .mono {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.sidebar-menu {
    position: fixed;
    z-index: 60;
    display: flex;
    flex-direction: column;
    width: 236px;
    max-height: min(420px, calc(100vh - 16px));
    overflow-y: auto;
    padding: 4px;
    box-shadow: var(--shadow-lg);
}

.sidebar-menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    padding: 6px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
}

.sidebar-menu button:hover:not(:disabled),
.sidebar-menu button:focus-visible {
    outline: none;
    background: var(--hover);
    color: var(--text);
}

.sidebar-menu button:disabled {
    opacity: 0.45;
    cursor: default;
}

.sidebar-menu button[aria-checked='true'] {
    color: var(--accent-text);
    opacity: 1;
}

.sidebar-menu .hidden {
    visibility: hidden;
}

.sidebar-menu .danger-item {
    color: var(--error-text);
}

.sidebar-menu .danger-item:hover:not(:disabled) {
    background: var(--error-soft);
    color: var(--error-text);
}

.item-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.menu-label {
    padding: 6px 10px 4px;
    overflow: hidden;
    color: var(--faint);
    font-size: 11.5px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.menu-note {
    padding: 4px 10px 6px;
    color: var(--faint);
    font-size: 11.5px;
    line-height: 1.4;
}

.menu-separator {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
}

@media (max-width: 1100px) {
    .db-row.nested .db-size {
        display: none;
    }
}

@media (width <= 900px) {
    .sidebar-connection {
        display: flex;
    }

    .db-row.nested .db-size {
        display: inline;
    }
}

@media (hover: none) {
    .row-menu {
        position: static;
        flex-shrink: 0;
        margin-right: 2px;
        opacity: 1;
        transform: none;
    }

    .db-row:hover .db-size,
    .db-row:focus-within .db-size {
        visibility: visible;
    }
}
</style>
