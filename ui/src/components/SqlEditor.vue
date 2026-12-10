<script setup lang="ts">
import { MariaSQL, sql } from '@codemirror/lang-sql'
import { oneDark } from '@codemirror/theme-one-dark'
import { keymap, placeholder } from '@codemirror/view'
import { EditorView, basicSetup } from 'codemirror'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { darkTheme } from '../theme'

const props = defineProps<{
    modelValue: string
    schema: Record<string, string[]>
    hint?: string
}>()

const emit = defineEmits<{
    'update:modelValue': [value: string]
    run: []
    format: []
}>()

const host = ref<HTMLDivElement | null>(null)
let view: EditorView | null = null

const surface = EditorView.theme({
    '&': {
        backgroundColor: 'var(--surface)',
        minHeight: '180px',
        maxHeight: '42vh',
    },
    '.cm-gutters': {
        backgroundColor: 'var(--surface-2)',
        borderRight: '1px solid var(--border)',
        color: 'var(--faint)',
    },
    '.cm-activeLine, .cm-activeLineGutter': {
        backgroundColor: 'var(--hover)',
    },
    '.cm-scroller': {
        lineHeight: '1.6',
    },
})

const create = () => {
    view?.destroy()
    view = new EditorView({
        doc: props.modelValue,
        parent: host.value as HTMLDivElement,
        extensions: [
            keymap.of([
                {
                    key: 'Mod-Enter',
                    run: () => {
                        emit('run')

                        return true
                    },
                },
                {
                    key: 'Shift-Alt-f',
                    run: () => {
                        emit('format')

                        return true
                    },
                },
            ]),
            basicSetup,
            ...(darkTheme.value ? [oneDark] : []),
            surface,
            EditorView.lineWrapping,
            placeholder(props.hint ?? 'SELECT * FROM table WHERE … — press ⌘↵ to run, Advise to explain'),
            sql({
                dialect: MariaSQL,
                schema: props.schema,
                upperCaseKeywords: true,
            }),
            EditorView.updateListener.of((update) => {
                if (update.docChanged) {
                    emit('update:modelValue', update.state.doc.toString())
                }
            }),
        ],
    })
}

watch(() => props.modelValue, (value) => {
    if (view !== null && value !== view.state.doc.toString()) {
        view.dispatch({
            changes: {
                from: 0,
                to: view.state.doc.length,
                insert: value,
            },
        })
    }
})

watch(() => props.schema, create)

watch(darkTheme, create)

onMounted(create)

onBeforeUnmount(() => view?.destroy())
</script>

<template>
    <div ref="host" class="editor" />
</template>

<style scoped>
.editor {
    overflow: hidden;
}
</style>
