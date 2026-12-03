import Anthropic from '@anthropic-ai/sdk'
import type { AiConfig } from '../config.js'

export type ChatTurn = {
    role: 'user' | 'assistant'
    content: string
}

export type AssistantEvent =
    | {
        type: 'text'
        text: string
    }
    | {
        type: 'done'
        model: string
        stopReason: string | null
    }
    | {
        type: 'error'
        error: string
    }

export const systemPrompt = [
    'You are a database performance consultant inside Strata, a database tool for developers.',
    'The first user message holds a description of one SQL query: the query, the server settings that matter, '
        + 'the full definition of every table it uses and of the tables one foreign key away, row counts, index '
        + 'statistics, the execution plan, an optional measured run, and the findings of Strata\'s rule-based '
        + 'advisor. Literal values may be replaced with ?.',
    'Explain what makes the query slow or risky, then give concrete, tested-looking fixes: a rewritten query, '
        + 'indexes as CREATE INDEX statements, or schema changes. Say which fix matters most and why, with the '
        + 'numbers from the plan. Build on the rule-based findings instead of repeating them; say when you '
        + 'disagree with one.',
    'Use the exact table and column names from the definitions and the SQL dialect of the engine. Never invent '
        + 'columns or tables. When the description is not enough to be sure, say what to check.',
    'Put every SQL statement in its own ```sql block. Keep the answer compact and use short headings.',
    'Answer in the language of the user\'s question.',
].join('\n\n')

const fallbackModels = new Set(['claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5',
    'claude-sonnet-5-5'])

export const failure = (error: unknown): string => {
    if (error instanceof Anthropic.AuthenticationError) {
        return 'The Claude API refused the API key'
    }

    if (error instanceof Anthropic.PermissionDeniedError) {
        return 'The API key may not use this model'
    }

    if (error instanceof Anthropic.NotFoundError) {
        return 'The configured model does not exist'
    }

    if (error instanceof Anthropic.RateLimitError) {
        return 'The Claude API is rate limited, try again in a minute'
    }

    if (error instanceof Anthropic.APIConnectionError) {
        return 'Strata cannot reach the Claude API'
    }

    if (error instanceof Anthropic.APIError) {
        return `The Claude API failed (${error.status ?? 'no status'}): ${error.message}`
    }

    return (error as Error).message
}

export const checkClaude = async (ai: AiConfig): Promise<string> => {
    const client = new Anthropic({
        apiKey: ai.apiKey,
        maxRetries: 0,
        timeout: 15000,
        ...ai.baseUrl === null ? {} : {
            baseURL: ai.baseUrl,
        },
    })

    try {
        const model = await client.models.retrieve(ai.model)

        return model.display_name
    } catch (error) {
        throw new Error(failure(error), {
            cause: error,
        })
    }
}

export async function* askClaude(
    ai: AiConfig,
    context: string,
    turns: ChatTurn[],
    signal: AbortSignal,
): AsyncGenerator<AssistantEvent> {
    const client = new Anthropic({
        apiKey: ai.apiKey,
        ...ai.baseUrl === null ? {} : {
            baseURL: ai.baseUrl,
        },
    })
    const [first, ...rest] = turns
    const messages: Anthropic.Beta.BetaMessageParam[] = [
        {
            role: 'user',
            content: [
                {
                    type: 'text',
                    text: context,
                    cache_control: {
                        type: 'ephemeral',
                    },
                },
                {
                    type: 'text',
                    text: first.content,
                },
            ],
        },
        ...rest.map((turn) => ({
            role: turn.role,
            content: turn.content,
        })),
    ]

    try {
        const stream = client.beta.messages.stream({
            model: ai.model,
            max_tokens: 64000,
            system: systemPrompt,
            output_config: {
                effort: ai.effort,
            },
            messages,
            ...fallbackModels.has(ai.model) ? {
                betas: ['server-side-fallback-2026-07-01'],
                fallbacks: 'default',
            } : {},
        }, {
            signal,
        })

        for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield {
                    type: 'text',
                    text: event.delta.text,
                }
            }
        }

        const message = await stream.finalMessage()

        if (message.stop_reason === 'refusal') {
            yield {
                type: 'error',
                error: 'Claude declined to answer this request',
            }
        }

        yield {
            type: 'done',
            model: message.model,
            stopReason: message.stop_reason,
        }
    } catch (error) {
        if (signal.aborted) {
            return
        }

        yield {
            type: 'error',
            error: failure(error),
        }
    }
}
