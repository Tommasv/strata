<script setup lang="ts">
import {
    Bot,
    Check,
    ChevronDown,
    ChevronRight,
    Copy,
    FileCode2,
    LoaderCircle,
    Send,
    ShieldCheck,
    SquarePen,
} from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { post, type AiContext } from '../api'
import { parseMarkdown } from '../markdown'

type Turn = {
    role: 'user' | 'assistant'
    content: string
}

const props = defineProps<{
    sql: string
    root: string
    enabled: boolean
    connectionLabel: string
    opened: number
}>()

const emit = defineEmits<{
    useSql: [sql: string]
}>()

const defaultQuestion = 'How can I make this query faster? Is anything about it risky?'

const context = ref<AiContext | null>(null)
const contextSql = ref('')
const includeValues = ref(false)
const measure = ref(false)
const preparing = ref(false)
const showContext = ref(false)
const question = ref(defaultQuestion)
const turns = ref<Turn[]>([])
const streaming = ref(false)
const servedBy = ref<string | null>(null)
const error = ref<string | null>(null)
const copied = ref<string | null>(null)
let controller: AbortController | null = null

const stale = computed(() => context.value !== null && contextSql.value !== props.sql)
const contextSize = computed(() => {
    const length = context.value?.text.length ?? 0

    return length < 1024 ? `${length} B` : `${(length / 1024).toFixed(1)} KB`
})
const rendered = computed(() => turns.value.map((turn) => turn.role === 'assistant'
    ? parseMarkdown(turn.content)
    : []))

const prepare = async () => {
    preparing.value = true
    error.value = null

    try {
        contextSql.value = props.sql
        context.value = await post<AiContext>(`${props.root}/ai/context`, {
            sql: props.sql,
            analyze: measure.value,
            includeValues: includeValues.value,
        })
        turns.value = []
        servedBy.value = null
    } catch (failure) {
        error.value = (failure as Error).message
        context.value = null
    } finally {
        preparing.value = false
    }
}

const copy = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text)
    copied.value = key
    window.setTimeout(() => {
        copied.value = null
    }, 1500)
}

const prompt = (): string => `${context.value?.text ?? ''}\n---\n\n${question.value.trim() || defaultQuestion}\n`

const ask = async () => {
    if (context.value === null || streaming.value || question.value.trim() === '') {
        return
    }

    error.value = null
    turns.value = [
        ...turns.value,
        {
            role: 'user',
            content: question.value.trim(),
        },
        {
            role: 'assistant',
            content: '',
        },
    ]
    question.value = ''
    streaming.value = true
    controller = new AbortController()
    const history = turns.value.slice(0, -1)
    const answer = turns.value.length - 1
    const append = (text: string) => {
        turns.value[answer] = {
            role: 'assistant',
            content: turns.value[answer].content + text,
        }
    }

    try {
        const response = await fetch(`${props.root}/ai/ask`, {
            method: 'POST',
            headers: {
                'x-strata': '1',
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                context: context.value.text,
                messages: history,
            }),
            signal: controller.signal,
        })

        if (! response.ok || response.body === null) {
            const body = await response.json().catch(() => ({})) as {
                error?: string
            }
            throw new Error(body.error ?? response.statusText)
        }

        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''

        for (;;) {
            const { done, value } = await reader.read()

            if (done) {
                break
            }

            buffer += value
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''

            for (const line of lines.filter((item) => item.trim() !== '')) {
                const event = JSON.parse(line) as {
                    type: 'text' | 'done' | 'error'
                    text?: string
                    model?: string
                    error?: string
                }

                if (event.type === 'text') {
                    append(event.text ?? '')
                } else if (event.type === 'error') {
                    error.value = event.error ?? 'The answer failed'
                } else {
                    servedBy.value = event.model ?? null
                }
            }
        }
    } catch (failure) {
        if (! controller.signal.aborted) {
            error.value = (failure as Error).message
        }
    } finally {
        streaming.value = false
        controller = null

        if (turns.value[answer]?.content === '') {
            turns.value = turns.value.slice(0, answer - 1)
            question.value = history[history.length - 1].content
        }
    }
}

const stop = () => {
    controller?.abort()
}

const keydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void ask()
    }
}

watch(() => props.opened, () => {
    if ((context.value === null || stale.value) && ! preparing.value && ! streaming.value) {
        void prepare()
    }
})

watch(() => props.root, () => {
    stop()
    context.value = null
    turns.value = []
})
</script>

<template>
    <div class="ai">
        <div class="card">
            <div class="card-head">
                <Bot class="icon-sm faint" />
                <h3>Ask AI about this query</h3>
                <span class="spacer" />
                <span v-if="enabled" class="badge accent">Claude</span>
                <span v-else class="badge">Copy only</span>
            </div>
            <div class="card-body setup">
                <p class="muted intro">
                    Strata describes the query for the AI: the SQL, the definitions of the tables it uses and of the
                    tables one foreign key away, row counts, index statistics, the execution plan and the advisor's
                    findings. Row contents are never included.
                </p>
                <div class="options">
                    <label class="check">
                        <input v-model="includeValues" type="checkbox">
                        Include literal values from the query
                    </label>
                    <label class="check">
                        <input v-model="measure" type="checkbox">
                        Measure the query once
                    </label>
                    <span class="spacer" />
                    <button
                        class="btn"
                        :class="{ primary: context === null || stale }"
                        :disabled="preparing"
                        @click="prepare"
                    >
                        <LoaderCircle v-if="preparing" class="icon-sm spinning" />
                        <FileCode2 v-else class="icon-sm" />
                        {{ context === null ? 'Prepare description' : 'Prepare again' }}
                    </button>
                </div>
                <div v-if="stale" class="callout warning small">
                    The query changed since the description was prepared.
                </div>
                <div v-if="! enabled" class="callout info small">
                    <ShieldCheck class="icon" />
                    <span>
                        Sending is off for {{ connectionLabel }}. Copy the description into any AI chat, or turn it on
                        with <code class="inline-code">ai: true</code> on the connection and an
                        <code class="inline-code">ai</code> section in the connections file.
                    </span>
                </div>
            </div>
            <template v-if="context">
                <button class="context-toggle" @click="showContext = ! showContext">
                    <ChevronDown v-if="showContext" class="icon-sm" />
                    <ChevronRight v-else class="icon-sm" />
                    <span>What {{ enabled ? 'will be sent' : 'gets copied' }}</span>
                    <span class="faint">
                        {{ context.tables.length }} {{ context.tables.length === 1 ? 'table' : 'tables' }}
                        <template v-if="context.related.length > 0">+ {{ context.related.length }} related</template>
                        · {{ contextSize }}
                    </span>
                    <span v-if="! includeValues" class="badge success">values hidden</span>
                    <span v-if="context.planError" class="badge warning">no plan</span>
                </button>
                <pre v-if="showContext" class="code-block mono context">{{ context.text }}</pre>
            </template>
        </div>

        <div v-for="(turn, index) in turns" :key="index" class="card turn" :class="turn.role">
            <div v-if="turn.role === 'user'" class="card-body question-text">{{ turn.content }}</div>
            <div v-else class="card-body answer">
                <div v-if="turn.content === '' && streaming" class="thinking faint">
                    <LoaderCircle class="icon-sm spinning" />Claude is reading the description…
                </div>
                <template v-for="(block, blockIndex) in rendered[index]" :key="blockIndex">
                    <component
                        :is="`h${Math.min(block.level + 2, 6)}`"
                        v-if="block.kind === 'heading'"
                        class="answer-heading"
                    >
                        <template v-for="(part, partIndex) in block.inline" :key="partIndex">
                            <code v-if="part.kind === 'code'" class="inline-code">{{ part.text }}</code>
                            <strong v-else-if="part.kind === 'strong'">{{ part.text }}</strong>
                            <template v-else>{{ part.text }}</template>
                        </template>
                    </component>
                    <p v-else-if="block.kind === 'paragraph'">
                        <template v-for="(part, partIndex) in block.inline" :key="partIndex">
                            <code v-if="part.kind === 'code'" class="inline-code">{{ part.text }}</code>
                            <strong v-else-if="part.kind === 'strong'">{{ part.text }}</strong>
                            <template v-else>{{ part.text }}</template>
                        </template>
                    </p>
                    <component
                        :is="block.ordered ? 'ol' : 'ul'"
                        v-else-if="block.kind === 'list'"
                        :start="block.ordered ? block.start : undefined"
                    >
                        <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
                            <template v-for="(part, partIndex) in item" :key="partIndex">
                                <code v-if="part.kind === 'code'" class="inline-code">{{ part.text }}</code>
                                <strong v-else-if="part.kind === 'strong'">{{ part.text }}</strong>
                                <template v-else>{{ part.text }}</template>
                            </template>
                        </li>
                    </component>
                    <div v-else class="code">
                        <pre class="code-block mono">{{ block.text }}</pre>
                        <div class="code-actions">
                            <button
                                v-if="block.language === 'sql' || block.language === ''"
                                class="btn ghost small-btn"
                                @click="emit('useSql', block.text)"
                            >
                                <SquarePen class="icon-sm" />Open in editor
                            </button>
                            <button class="btn ghost small-btn" @click="copy(`${index}:${blockIndex}`, block.text)">
                                <Check v-if="copied === `${index}:${blockIndex}`" class="icon-sm" />
                                <Copy v-else class="icon-sm" />Copy
                            </button>
                        </div>
                    </div>
                </template>
            </div>
        </div>

        <div v-if="error" class="callout error">{{ error }}</div>

        <div v-if="context" class="card composer">
            <textarea
                v-model="question"
                class="input question"
                rows="3"
                :placeholder="turns.length === 0 ? defaultQuestion : 'Ask a follow-up question'"
                :disabled="streaming"
                @keydown="keydown"
            />
            <div class="composer-actions">
                <span v-if="servedBy" class="faint small">Answered by {{ servedBy }}</span>
                <span class="spacer" />
                <button class="btn" @click="copy('prompt', prompt())">
                    <Check v-if="copied === 'prompt'" class="icon-sm" />
                    <Copy v-else class="icon-sm" />Copy as prompt
                </button>
                <button v-if="streaming" class="btn" @click="stop">Stop</button>
                <button
                    v-else
                    class="btn primary"
                    :disabled="! enabled || stale || question.trim() === ''"
                    :title="enabled ? 'Sends the description and the question to Claude' : 'Sending is off'"
                    @click="ask"
                >
                    <Send class="icon-sm" />{{ turns.length === 0 ? 'Send to Claude' : 'Ask' }}
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped>
.ai {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.setup {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.intro {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
}

.options {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 18px;
}

.check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-2);
    font-size: 13px;
    cursor: pointer;
}

.small {
    font-size: 12.5px;
}

.context-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 10px 16px;
    border: none;
    border-top: 1px solid var(--border);
    background: transparent;
    color: var(--text);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
}

.context-toggle:hover {
    background: var(--hover);
}

.context {
    max-height: 420px;
    margin: 0 16px 16px;
    overflow: auto;
    font-size: 12px;
}

.turn.user {
    align-self: flex-end;
    max-width: 80%;
    background: var(--accent-soft);
    border-color: transparent;
}

.question-text {
    color: var(--accent-text);
    white-space: pre-wrap;
}

.answer {
    display: flex;
    flex-direction: column;
    gap: 10px;
    font-size: 13.5px;
    line-height: 1.6;
}

.answer p,
.answer ul,
.answer ol {
    margin: 0;
}

.answer ul,
.answer ol {
    padding-left: 20px;
}

.answer li + li {
    margin-top: 4px;
}

.answer-heading {
    margin: 6px 0 0;
    font-size: 14px;
    font-weight: 650;
}

.code {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.code-actions {
    display: flex;
    justify-content: flex-end;
    gap: 4px;
}

.small-btn {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
}

.thinking {
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.composer {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
}

.question {
    height: auto;
    padding: 8px 10px;
    font-family: inherit;
    line-height: 1.5;
    resize: vertical;
}

.composer-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.spinning {
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}
</style>
