import { describe, expect, it } from 'vitest'
import { maskLiterals, tablesInQuery } from '../../src/ai/context.js'
import { parseAi, parseConfigDocument } from '../../src/config.js'
import type { TableSummary } from '../../src/drivers/types.js'
import { parseMarkdown } from '../../ui/src/markdown.js'

const table = (name: string): TableSummary => ({
    name,
    schema: null,
    type: 'table',
    engine: null,
    collation: null,
    estimatedRows: 0,
    sizeBytes: 0,
    autoIncrement: null,
    comment: '',
})

describe('literal masking', () => {
    it('hides strings and numbers but keeps identifiers, LIMIT and OFFSET', () => {
        expect(maskLiterals('SELECT t1.id FROM t1 WHERE email = \'a\'\'b@example.test\' AND total > -12.5e3 '
            + 'AND code IN (1, 2) LIMIT 10 OFFSET 20', 'mariadb'))
            .toBe('SELECT t1.id FROM t1 WHERE email = ? AND total > ? AND code IN (?, ?) LIMIT 10 OFFSET 20')
    })

    it('keeps column positions in ORDER BY and GROUP BY', () => {
        expect(maskLiterals('SELECT a, COUNT(*) FROM t WHERE b = 3 GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5', 'mariadb'))
            .toBe('SELECT a, COUNT(*) FROM t WHERE b = ? GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5')
    })

    it('treats double quotes as strings only in MariaDB', () => {
        expect(maskLiterals('WHERE name = "Jana"', 'mariadb')).toBe('WHERE name = ?')
        expect(maskLiterals('WHERE "name" = \'Jana\'', 'postgres')).toBe('WHERE "name" = ?')
    })

    it('masks values inside a PostgreSQL plan condition', () => {
        expect(maskLiterals('Filter: ((email)::text = \'jana@example.test\'::text) AND (id > 5)', 'postgres'))
            .toBe('Filter: ((email)::text = ?::text) AND (id > ?)')
    })
})

describe('tables in a query', () => {
    const tables = [table('orders'), table('order_items'), table('audit.log'), table('log')]

    it('finds whole names, quoted or qualified by schema', () => {
        expect(tablesInQuery('SELECT * FROM `orders` o JOIN "audit"."log" l ON l.id = o.id', tables))
            .toEqual(['orders', 'audit.log'])
    })

    it('does not match a name that is only part of another', () => {
        expect(tablesInQuery('SELECT * FROM order_items', tables)).toEqual(['order_items'])
    })
})

describe('AI settings', () => {
    it('is off without an ai section', () => {
        expect(parseAi(undefined)).toBeNull()
    })

    it('reads the key from the environment and defaults the model and effort', () => {
        process.env.STRATA_TEST_AI_KEY = 'key-from-env'

        expect(parseAi({
            apiKeyEnv: 'STRATA_TEST_AI_KEY',
        })).toEqual({
            apiKey: 'key-from-env',
            model: 'claude-opus-5-5',
            effort: 'high',
            baseUrl: null,
            problem: null,
        })
        expect(parseAi({
            apiKeyEnv: 'STRATA_TEST_AI_MISSING',
        })?.problem).toBe('Environment variable STRATA_TEST_AI_MISSING is not set')
    })

    it('rejects a wrong effort or a missing key source', () => {
        expect(() => parseAi({
            apiKeyEnv: 'X',
            effort: 'extreme',
        })).toThrow('ai.effort must be one of')
        expect(() => parseAi({})).toThrow('ai needs apiKeyEnv or apiKeyFile')
    })

    it('turns AI on per connection even when the key is set in the app', () => {
        const document = `
connections:
    - id: local
      host: db
      ai: true
    - id: client
      host: db
`

        expect(parseConfigDocument(document).ai).toBeNull()
        expect(parseConfigDocument(`ai:\n    apiKeyEnv: STRATA_TEST_AI_KEY\n${document}`).connections
            .map((connection) => [connection.id, connection.ai])).toEqual([['local', true], ['client', false]])
    })
})

describe('answer rendering', () => {
    it('splits headings, lists, paragraphs and code blocks', () => {
        expect(parseMarkdown('## Why\nThe **plan** reads `orders`.\n\n- one\n- two\n\n```sql\nSELECT 1;\n```'))
            .toEqual([
                {
                    kind: 'heading',
                    level: 2,
                    inline: [
                        {
                            kind: 'text',
                            text: 'Why',
                        },
                    ],
                },
                {
                    kind: 'paragraph',
                    inline: [
                        {
                            kind: 'text',
                            text: 'The ',
                        },
                        {
                            kind: 'strong',
                            text: 'plan',
                        },
                        {
                            kind: 'text',
                            text: ' reads ',
                        },
                        {
                            kind: 'code',
                            text: 'orders',
                        },
                        {
                            kind: 'text',
                            text: '.',
                        },
                    ],
                },
                {
                    kind: 'list',
                    ordered: false,
                    start: 1,
                    items: [
                        [
                            {
                                kind: 'text',
                                text: 'one',
                            },
                        ],
                        [
                            {
                                kind: 'text',
                                text: 'two',
                            },
                        ],
                    ],
                },
                {
                    kind: 'code',
                    language: 'sql',
                    text: 'SELECT 1;',
                },
            ])
    })

    it('continues the numbering of a list split by a code block', () => {
        expect(parseMarkdown('1. one\n\n```sql\nSELECT 1;\n```\n\n2. two').map((block) =>
            block.kind === 'list' ? block.start : block.kind)).toEqual([1, 'code', 2])
    })

    it('shows an unfinished code block while the answer streams', () => {
        expect(parseMarkdown('```sql\nSELECT')).toEqual([
            {
                kind: 'code',
                language: 'sql',
                text: 'SELECT',
            },
        ])
    })
})
