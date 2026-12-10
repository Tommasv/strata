<script setup lang="ts">
import { Bookmark, Check, ChevronDown, Link2, Pencil, Save, Trash2, Users } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SavedView } from '../tableViews'

const props = defineProps<{
    views: SavedView[]
    active: SavedView | null
    modified: boolean
    busy: boolean
}>()

const emit = defineEmits<{
    apply: [view: SavedView | null]
    saveAs: [name: string, shared: boolean]
    update: [view: SavedView]
    rename: [view: SavedView, name: string]
    share: [view: SavedView, shared: boolean]
    remove: [view: SavedView]
    copyLink: []
}>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)
const saving = ref(false)
const name = ref('')
const shared = ref(false)
const renaming = ref<number | null>(null)
const renameDraft = ref('')
const nameInput = ref<HTMLInputElement | null>(null)

const mine = computed(() => props.views.filter((view) => view.mine))
const others = computed(() => props.views.filter((view) => ! view.mine))
const label = computed(() => props.active === null ? 'Views' : props.active.name)
const groups = computed(() => [
    {
        title: 'My views',
        items: mine.value,
    },
    {
        title: 'Shared with me',
        items: others.value,
    },
])

const close = () => {
    open.value = false
    saving.value = false
    renaming.value = null
}

const panelStyle = ref<Record<string, string>>({})

const toggle = () => {
    if (open.value) {
        close()

        return
    }

    const rect = root.value?.getBoundingClientRect()

    if (rect !== undefined) {
        const width = Math.min(340, window.innerWidth - 24)
        const left = Math.min(Math.max(12, rect.right - width), window.innerWidth - 12 - width)
        panelStyle.value = {
            left: `${left - rect.left}px`,
            width: `${width}px`,
        }
    }

    open.value = true
}

const startSaving = async () => {
    saving.value = true
    name.value = ''
    shared.value = false
    await nextTick()
    nameInput.value?.focus()
}

const submit = () => {
    if (name.value.trim() === '') {
        return
    }

    emit('saveAs', name.value.trim(), shared.value)
    close()
}

const saveChanges = (view: SavedView) => {
    emit('update', view)
    close()
}

const startRename = (view: SavedView) => {
    renaming.value = view.id
    renameDraft.value = view.name
}

const submitRename = (view: SavedView) => {
    if (renameDraft.value.trim() !== '' && renameDraft.value.trim() !== view.name) {
        emit('rename', view, renameDraft.value.trim())
    }

    renaming.value = null
}

const choose = (view: SavedView | null) => {
    emit('apply', view)
    close()
}

const onDocumentClick = (event: MouseEvent) => {
    if (open.value && root.value !== null && ! root.value.contains(event.target as HTMLElement)) {
        close()
    }
}

onMounted(() => {
    document.addEventListener('mousedown', onDocumentClick)
})

onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onDocumentClick)
})
</script>

<template>
    <div ref="root" class="views-menu">
        <button
            type="button"
            class="btn trigger"
            :class="{ active: open || props.active !== null }"
            title="Saved views of this table: filters, sorting and hidden columns"
            aria-haspopup="true"
            :aria-expanded="open"
            @click="toggle"
        >
            <Bookmark class="icon-sm" />
            <span class="trigger-label">{{ label }}</span>
            <span v-if="props.active !== null && props.modified" class="dot" title="Changed since it was saved" />
            <ChevronDown class="icon-sm" />
        </button>
        <div v-if="open" class="panel card" :style="panelStyle" @keydown.esc="close">
            <div class="list">
                <button type="button" class="item" @click="choose(null)">
                    <span class="mark"><Check v-if="props.active === null" class="icon-sm" /></span>
                    <span class="name">All rows</span>
                    <span class="muted small">default</span>
                </button>
                <template v-for="group in groups" :key="group.title">
                    <div v-if="group.items.length > 0" class="group">{{ group.title }}</div>
                    <div
                        v-for="view in group.items"
                        :key="view.id"
                        class="item"
                        :class="{ current: props.active?.id === view.id }"
                    >
                        <form v-if="renaming === view.id" class="rename" @submit.prevent="submitRename(view)">
                            <input
                                v-model="renameDraft"
                                class="input"
                                maxlength="80"
                                aria-label="New name"
                                autofocus
                                @keydown.esc.stop="renaming = null"
                            >
                            <button type="submit" class="btn primary small">Rename</button>
                        </form>
                        <template v-else>
                            <button type="button" class="choose" @click="choose(view)">
                                <span class="mark"><Check v-if="props.active?.id === view.id" class="icon-sm" /></span>
                                <span class="name">{{ view.name }}</span>
                                <span v-if="! view.mine" class="muted small owner">{{ view.owner }}</span>
                                <Users
                                    v-else-if="view.shared"
                                    class="icon-sm faint"
                                    aria-label="Shared"
                                />
                            </button>
                            <span v-if="view.editable" class="actions">
                                <button
                                    type="button"
                                    class="btn ghost icon-only small"
                                    :title="view.shared ? 'Stop sharing' : 'Share with everyone on this connection'"
                                    :class="{ on: view.shared }"
                                    @click="emit('share', view, ! view.shared)"
                                >
                                    <Users class="icon-sm" />
                                </button>
                                <button
                                    type="button"
                                    class="btn ghost icon-only small"
                                    title="Rename"
                                    @click="startRename(view)"
                                >
                                    <Pencil class="icon-sm" />
                                </button>
                                <button
                                    type="button"
                                    class="btn ghost icon-only small danger"
                                    title="Delete"
                                    @click="emit('remove', view)"
                                >
                                    <Trash2 class="icon-sm" />
                                </button>
                            </span>
                        </template>
                    </div>
                </template>
                <p v-if="props.views.length === 0" class="empty muted small">
                    Save the current filters, sorting and hidden columns to come back to them in one click.
                </p>
            </div>
            <form v-if="saving" class="save" @submit.prevent="submit">
                <input
                    ref="nameInput"
                    v-model="name"
                    class="input"
                    maxlength="80"
                    placeholder="Name of the view"
                    aria-label="Name of the view"
                    @keydown.esc.stop="saving = false"
                >
                <label class="check">
                    <input v-model="shared" type="checkbox">
                    <span>Share with everyone who can open this connection</span>
                </label>
                <div class="save-actions">
                    <button type="button" class="btn ghost small" @click="saving = false">Cancel</button>
                    <button type="submit" class="btn primary small" :disabled="name.trim() === '' || props.busy">
                        Save view
                    </button>
                </div>
            </form>
            <div v-else class="footer">
                <button
                    v-if="props.active !== null && props.active.editable && props.modified"
                    type="button"
                    class="btn small primary"
                    :disabled="props.busy"
                    @click="saveChanges(props.active)"
                >
                    <Save class="icon-sm" />Save changes
                </button>
                <button type="button" class="btn small" @click="startSaving">
                    <Bookmark class="icon-sm" />Save as new view
                </button>
                <button
                    type="button"
                    class="btn small"
                    title="Copy a link to the table with these filters, sorting and hidden columns"
                    @click="emit('copyLink')"
                >
                    <Link2 class="icon-sm" />Copy link
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped>
.views-menu {
    position: relative;
}

.trigger {
    max-width: 220px;
}

.trigger-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.btn.active {
    border-color: var(--accent);
    color: var(--accent-text);
}

.dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
}

.panel {
    position: absolute;
    top: 38px;
    z-index: 30;
    display: flex;
    flex-direction: column;
    max-height: min(480px, calc(100vh - 220px));
    padding: 6px;
    box-shadow: var(--shadow-lg);
}

.list {
    overflow-y: auto;
}

.group {
    padding: 10px 8px 4px;
    color: var(--faint);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
}

.item {
    display: flex;
    align-items: center;
    gap: 2px;
    width: 100%;
    min-height: 32px;
    border: 0;
    border-radius: 6px;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
}

button.item,
.choose {
    cursor: pointer;
}

button.item {
    gap: 8px;
    padding: 0 8px 0 4px;
    font-size: 13px;
}

.item:hover,
.item.current {
    background: var(--hover);
}

.choose {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 6px 0 4px;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    font-size: 13px;
    text-align: left;
}

.mark {
    display: inline-flex;
    flex: none;
    width: 16px;
    color: var(--accent-text);
}

.name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.owner {
    flex: none;
    max-width: 110px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.actions {
    display: flex;
    flex: none;
    gap: 2px;
    padding-right: 2px;
    opacity: 0;
}

.item:hover .actions,
.actions:focus-within {
    opacity: 1;
}

.actions .on {
    color: var(--accent-text);
}

.actions .danger:hover {
    color: var(--error-text);
}

.rename {
    display: flex;
    flex: 1;
    gap: 6px;
    padding: 3px 2px 3px 4px;
}

.rename .input {
    flex: 1;
    min-width: 0;
    height: 28px;
}

.empty {
    margin: 6px 8px 8px 28px;
    line-height: 1.45;
}

.footer,
.save {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
    padding: 8px 4px 2px;
    border-top: 1px solid var(--border);
}

.save {
    flex-direction: column;
}

.save .input {
    height: 32px;
}

.check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12.5px;
    line-height: 1.4;
    cursor: pointer;
}

.check input {
    margin-top: 2px;
}

.save-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
}

.btn.small {
    height: 28px;
    padding: 0 10px;
    font-size: 12px;
}

.btn.icon-only.small {
    width: 26px;
    height: 26px;
    padding: 0;
}

@media (hover: none) {
    .actions {
        opacity: 1;
    }
}
</style>
