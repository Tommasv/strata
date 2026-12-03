import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/http/app.js'
import { createStore } from '../../src/store.js'
import { createDatabase, dropDatabase, headers, query, testConfig } from './helpers.js'

const database = 'strata_it_ai'
const base = testConfig()
const received: Array<{
    url: string
    headers: IncomingHttpHeaders
    body: Record<string, unknown>
}> = []

const sse = (events: Array<Record<string, unknown>>): string => events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')

const fake: Server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
        body += chunk.toString()
    })
    request.on('end', () => {
        received.push({
            url: request.url ?? '',
            headers: request.headers,
            body: JSON.parse(body) as Record<string, unknown>,
        })
        response.writeHead(200, {
            'content-type': 'text/event-stream',
        })
        response.end(sse([
            {
                type: 'message_start',
                message: {
                    id: 'msg_test',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-opus-5-5',
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                        input_tokens: 10,
                        output_tokens: 1,
                    },
                },
            },
            {
                type: 'content_block_start',
                index: 0,
                content_block: {
                    type: 'text',
                    text: '',
                },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: {
                    type: 'text_delta',
                    text: 'Add an index on ',
                },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: {
                    type: 'text_delta',
                    text: '`customers.email`.',
                },
            },
            {
                type: 'content_block_stop',
                index: 0,
            },
            {
                type: 'message_delta',
                delta: {
                    stop_reason: 'end_turn',
                    stop_sequence: null,
                },
                usage: {
                    output_tokens: 8,
                },
            },
            {
                type: 'message_stop',
            },
        ]))
    })
})

let app: ReturnType<typeof createApp> | null = null
const store = createStore(':memory:')

const sql = 'SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id '
    + 'WHERE c.email = \'jana.novakova@example.test\' AND o.total > 1250.5 ORDER BY o.created_at LIMIT 20'

const post = (url: string, payload: object) => {
    if (app === null) {
        throw new Error('The app is not ready')
    }

    return app.app.inject({
        method: 'POST',
        url,
        headers,
        payload,
    })
}

beforeAll(async () => {
    await createDatabase(database)
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', () => resolve()))
    app = createApp({
        config: {
            ...base,
            ai: {
                apiKey: 'test-key',
                model: 'claude-opus-5-5',
                effort: 'high',
                baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
                problem: null,
            },
            connections: base.connections.map((connection) => ({
                ...connection,
                ai: connection.id === 'it',
            })),
        },
        store,
        uiDir: null,
    })
})

afterAll(async () => {
    await app?.close()
    store.close()
    fake.close()
    await dropDatabase(database)
})

describe('AI description of a query', () => {
    it('describes the tables, their relations and the plan without row contents or literal values', async () => {
        const response = await post(`/api/c/it/db/${database}/ai/context`, {
            sql,
        })
        expect(response.statusCode, response.body).toBe(200)
        const context = response.json() as {
            text: string
            tables: string[]
            related: string[]
            planError: string | null
        }
        const emails = await query<{
            email: string
        }>(`SELECT email FROM ${database}.customers`)

        expect(context.tables.sort()).toEqual(['customers', 'orders'])
        expect(context.related.sort()).toEqual(['audit_log', 'order_items'])
        expect(context.planError).toBeNull()
        expect(context.text).toContain('CREATE TABLE `orders`')
        expect(context.text).toContain('CONSTRAINT `orders_customer` FOREIGN KEY')
        expect(context.text).toContain('- order_items.(order_id) → orders.(id)')
        expect(context.text).toContain('## Execution plan')
        expect(context.text).toContain('## Findings of the rule-based advisor')
        expect(context.text).toContain('c.email = ? AND o.total > ? ORDER BY o.created_at LIMIT 20')
        expect(context.text).not.toContain('jana.novakova')
        expect(context.text).not.toContain('1250.5')
        expect(emails.length).toBeGreaterThan(0)
        expect(emails.filter((row) => context.text.includes(row.email))).toEqual([])
    })

    it('keeps the literal values when asked to', async () => {
        const response = await post(`/api/c/it/db/${database}/ai/context`, {
            sql,
            includeValues: true,
        })

        expect(response.json().text).toContain('\'jana.novakova@example.test\' AND o.total > 1250.5')
    })

    it('still describes the tables when the plan cannot be read', async () => {
        const response = await post(`/api/c/it/db/${database}/ai/context`, {
            sql: 'SELECT * FROM orders WHERE id = ?',
        })
        const context = response.json()

        expect(context.tables).toEqual(['orders'])
        expect(context.planError).toContain('placeholders')
        expect(context.text).toContain('The plan could not be read')
    })
})

describe('asking Claude', () => {
    it('refuses a connection without AI', async () => {
        const response = await post('/api/c/ro/db/information_schema/ai/ask', {
            context: 'x',
            messages: [
                {
                    role: 'user',
                    content: 'Why?',
                },
            ],
        })

        expect(response.statusCode).toBe(409)
        expect(response.json().error).toContain('AI is not turned on for Read only')
    })

    it('rejects a conversation that does not end with a question', async () => {
        const response = await post(`/api/c/it/db/${database}/ai/ask`, {
            context: 'description',
            messages: [
                {
                    role: 'assistant',
                    content: 'Hi',
                },
            ],
        })

        expect(response.statusCode).toBe(400)
    })

    it('streams the answer and sends exactly the description and the conversation', async () => {
        received.length = 0
        const response = await post(`/api/c/it/db/${database}/ai/ask`, {
            context: 'The described query',
            messages: [
                {
                    role: 'user',
                    content: 'How can I make it faster?',
                },
                {
                    role: 'assistant',
                    content: 'Use an index.',
                },
                {
                    role: 'user',
                    content: 'Which one?',
                },
            ],
        })
        const events = response.body.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)

        expect(response.statusCode).toBe(200)
        expect(response.headers['content-type']).toContain('application/x-ndjson')
        expect(events.filter((event) => event.type === 'text').map((event) => event.text).join(''))
            .toBe('Add an index on `customers.email`.')
        expect(events.at(-1)).toEqual({
            type: 'done',
            model: 'claude-opus-5-5',
            stopReason: 'end_turn',
        })
        expect(received).toHaveLength(1)
        expect(received[0].headers.authorization).toBe('Bearer test-key')
        expect(String(received[0].headers['anthropic-beta'])).toContain('server-side-fallback-2026-07-01')
        expect(received[0].body).toMatchObject({
            model: 'claude-opus-5-5',
            stream: true,
            fallbacks: 'default',
            output_config: {
                effort: 'high',
            },
            messages: [
                {
                    role: 'user',
                    content: [
                        {
                            type: 'text',
                            text: 'The described query',
                        },
                        {
                            type: 'text',
                            text: 'How can I make it faster?',
                        },
                    ],
                },
                {
                    role: 'assistant',
                    content: 'Use an index.',
                },
                {
                    role: 'user',
                    content: 'Which one?',
                },
            ],
        })
    })
})
