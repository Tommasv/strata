<script setup lang="ts">
import { ChevronDown, Paperclip, X } from 'lucide-vue-next'
import { computed, ref, useId } from 'vue'
import type { Column } from '../api'
import {
    acceptsHash,
    acceptsUuid,
    booleanValues,
    databaseFunctions,
    fieldKindOf,
    isDatabaseFunction,
    maxUploadBytes,
    joinSet,
    splitSet,
    type FileDraft,
    type Suggestion,
} from '../fieldKind'
import { dateKindOf } from '../dateInput'
import { bytes } from '../format'
import DatePicker from './DatePicker.vue'

const props = defineProps<{
    column: Column
    value: string | null
    valueFunction: string
    postgres: boolean
    suggestions: Suggestion[]
    file: FileDraft | null
    storedBytes: number | null
}>()

const emit = defineEmits<{
    'update:value': [value: string | null]
    'update:valueFunction': [value: string]
    'update:file': [value: FileDraft | null]
}>()

const fileError = ref<string | null>(null)

const listId = useId()
const kind = computed(() => fieldKindOf(props.column))
const isNull = computed(() => props.value === null)
const options = computed(() => props.column.options ?? [])
const chosen = computed(() => splitSet(props.value))
const booleans = computed(() => {
    const [yes, no] = booleanValues(props.postgres)

    return props.postgres
        ? [yes, no].map((value) => ({
            value,
            label: value,
        }))
        : [
            {
                value: yes,
                label: `${yes} · true`,
            },
            {
                value: no,
                label: `${no} · false`,
            },
        ]
})

const functionGroups = computed(() => [
    {
        label: 'PHP password_hash',
        show: acceptsHash(props.column),
        functions: [
            {
                value: 'bcrypt',
                label: 'bcrypt',
            },
            {
                value: 'argon2id',
                label: 'Argon2id',
            },
        ],
    },
    {
        label: 'Digest',
        show: acceptsHash(props.column),
        functions: [
            {
                value: 'md5',
                label: 'MD5',
            },
            {
                value: 'sha1',
                label: 'SHA-1',
            },
            {
                value: 'sha256',
                label: 'SHA-256',
            },
        ],
    },
    {
        label: 'Generate',
        show: acceptsUuid(props.column),
        functions: [
            {
                value: 'uuid',
                label: 'UUID',
            },
        ],
    },
    {
        label: 'Database',
        show: dateKindOf(props.column.dataType) !== null,
        functions: [databaseFunctions[dateKindOf(props.column.dataType) ?? 'datetime']],
    },
].filter((group) => group.show))

const generated = computed(() => props.valueFunction === 'uuid' || isDatabaseFunction(props.valueFunction))

const rowClasses = computed(() => ({
    top: kind.value === 'longText' || kind.value === 'set',
    dated: kind.value === 'date' && ! generated.value,
}))

const emptyChoice = computed(() => {
    if (isNull.value) {
        return 'NULL'
    }

    return props.column.defaultValue === null ? 'Choose…' : `Default (${props.column.defaultValue})`
})

const placeholder = computed(() => {
    if (isNull.value) {
        return 'NULL'
    }

    if (props.valueFunction === 'uuid') {
        return 'Generated when you review'
    }

    if (isDatabaseFunction(props.valueFunction)) {
        return 'Set on save'
    }

    return props.valueFunction === '' ? props.column.defaultValue ?? '' : 'Value to hash'
})

const write = (event: Event) => {
    emit('update:value', (event.target as HTMLInputElement).value)
}

const toggleOption = (option: string) => {
    const next = chosen.value.includes(option)
        ? chosen.value.filter((item) => item !== option)
        : [...chosen.value, option]
    emit('update:value', joinSet(options.value, next))
}

const readFile = (event: Event) => {
    const input = event.target as HTMLInputElement
    const chosenFile = input.files?.[0]
    input.value = ''
    fileError.value = null

    if (chosenFile === undefined) {
        return
    }

    if (chosenFile.size > maxUploadBytes) {
        fileError.value = `The file has ${bytes(chosenFile.size)}; the limit is ${bytes(maxUploadBytes)}`

        return
    }

    const reader = new window.FileReader()
    reader.onload = () => emit('update:file', {
        name: chosenFile.name,
        size: chosenFile.size,
        base64: String(reader.result).replace(/^data:[^,]*,/, ''),
    })
    reader.readAsDataURL(chosenFile)
}

const toggleNull = () => {
    emit('update:value', isNull.value ? '' : null)
}
</script>

<template>
    <span class="field-row" :class="rowClasses">
        <span v-if="kind === 'enum' || kind === 'boolean'" class="select grow">
            <select
                :value="value ?? ''"
                :disabled="isNull"
                :aria-label="column.name"
                @change="write"
            >
                <option value="" :disabled="value !== '' && column.defaultValue === null">{{ emptyChoice }}</option>
                <template v-if="kind === 'enum'">
                    <option v-for="option in options" :key="option" :value="option">{{ option }}</option>
                </template>
                <template v-else>
                    <option v-for="choice in booleans" :key="choice.value" :value="choice.value">
                        {{ choice.label }}
                    </option>
                </template>
            </select>
            <ChevronDown class="icon-sm chevron" />
        </span>
        <span v-else-if="kind === 'set'" class="choices grow" :class="{ disabled: isNull }">
            <label v-for="option in options" :key="option" class="choice">
                <input
                    type="checkbox"
                    :checked="chosen.includes(option)"
                    :disabled="isNull"
                    @change="toggleOption(option)"
                >
                {{ option }}
            </label>
        </span>
        <textarea
            v-else-if="kind === 'longText'"
            class="input mono grow"
            rows="3"
            :value="value ?? ''"
            :disabled="isNull"
            :placeholder="placeholder"
            :aria-label="column.name"
            @input="write"
        />
        <span v-else-if="kind === 'binary'" class="upload grow" :class="{ disabled: isNull }">
            <span class="upload-state">
                <template v-if="file">
                    <Paperclip class="icon-sm faint" />
                    <span class="upload-name">{{ file.name }}</span>
                    <span class="faint upload-size">{{ bytes(file.size) }}</span>
                    <button
                        type="button"
                        class="upload-clear"
                        title="Keep the stored value"
                        aria-label="Remove the chosen file"
                        @click="emit('update:file', null)"
                    >
                        <X class="icon-sm" />
                    </button>
                </template>
                <span v-else-if="isNull" class="faint">NULL</span>
                <span v-else-if="storedBytes !== null" class="faint">{{ bytes(storedBytes) }} stored</span>
                <span v-else class="faint">No file</span>
            </span>
            <label class="btn upload-button" :class="{ disabled: isNull }">
                Choose file…
                <input type="file" class="upload-input" :disabled="isNull" @change="readFile">
            </label>
            <span v-if="fileError" class="upload-error">{{ fileError }}</span>
        </span>
        <template v-else>
            <input
                class="input mono grow"
                :value="value ?? ''"
                :disabled="isNull || generated"
                :placeholder="placeholder"
                :aria-label="column.name"
                :list="suggestions.length > 0 ? listId : undefined"
                @input="write"
            >
            <datalist v-if="suggestions.length > 0" :id="listId">
                <option v-for="suggestion in suggestions" :key="suggestion.value" :value="suggestion.value">
                    {{ suggestion.label }}
                </option>
            </datalist>
        </template>
        <DatePicker
            v-if="kind === 'date' && ! generated"
            :data-type="column.dataType"
            :value="value"
            :disabled="isNull"
            @pick="emit('update:value', $event)"
        />
        <span v-if="functionGroups.length > 0" class="select function-select">
            <select
                :value="valueFunction"
                :disabled="isNull"
                :aria-label="`Function for ${column.name}`"
                title="Compute the value before saving"
                @change="emit('update:valueFunction', ($event.target as HTMLSelectElement).value)"
            >
                <option value="">No function</option>
                <optgroup v-for="group in functionGroups" :key="group.label" :label="group.label">
                    <option v-for="item in group.functions" :key="item.value" :value="item.value">
                        {{ item.label }}
                    </option>
                </optgroup>
            </select>
            <ChevronDown class="icon-sm chevron" />
        </span>
        <label v-if="column.nullable" class="switch" title="NULL">
            <input type="checkbox" :checked="isNull" @change="toggleNull">
            <span class="track" />
            NULL
        </label>
    </span>
</template>

<style scoped>
.field-row {
    display: flex;
    align-items: center;
    gap: 10px;
}

.field-row.top {
    align-items: flex-start;
}

.field-row.top .switch {
    margin-top: 7px;
}

.grow {
    flex: 1;
    min-width: 0;
}

.select.grow select {
    width: 100%;
}

textarea.input {
    height: auto;
    min-height: 68px;
    padding-top: 7px;
    padding-bottom: 7px;
    resize: vertical;
    line-height: 1.45;
}

.function-select {
    flex-shrink: 0;
}

@media (width <= 600px) {
    .field-row {
        flex-wrap: wrap;
    }

    .grow {
        flex-basis: 100%;
    }

    .dated .grow {
        flex-basis: calc(100% - 42px);
    }

    .function-select {
        flex: 1;
    }

    .function-select select {
        width: 100%;
    }
}

.upload {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.upload.disabled .upload-state {
    opacity: 0.6;
}

.upload-state {
    display: inline-flex;
    flex: 1;
    align-items: center;
    gap: 6px;
    min-width: 0;
    min-height: 32px;
    font-size: 12.5px;
}

.upload-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.upload-size {
    flex-shrink: 0;
    white-space: nowrap;
}

.upload-clear {
    display: inline-flex;
    padding: 2px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--muted);
}

.upload-clear:hover {
    color: var(--text);
}

.upload-button {
    position: relative;
    flex-shrink: 0;
    cursor: pointer;
}

.upload-button.disabled {
    opacity: 0.5;
    pointer-events: none;
}

.upload-input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
}

.upload-error {
    flex-basis: 100%;
    color: var(--error-text);
    font-size: 12px;
}

.choices {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.choices.disabled {
    opacity: 0.5;
}

.choice {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    font-size: 12.5px;
    cursor: pointer;
}

.choice:has(input:checked) {
    border-color: var(--accent);
    background: var(--accent-soft);
}
</style>
