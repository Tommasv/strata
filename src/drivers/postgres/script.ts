import { Transform, type TransformCallback } from 'node:stream'
import { InvalidRequestError } from '../errors.js'

type State = 'normal' | 'string' | 'escapedString' | 'escape' | 'identifier' | 'tag' | 'dollar' | 'line' | 'block'
    | 'meta' | 'metaLine' | 'copyStart' | 'copy'

const allowedMeta = new Set(['restrict', 'unrestrict'])

const statementLimit = 400

const wordCharacter = /[\w$]/

const identifierCharacter = /\w/

const namePattern = '(?:"[^"]+"|[\\w$]+)'

const tablePattern = new RegExp('^(?:CREATE\\s+(?:UNLOGGED\\s+)?TABLE|INSERT\\s+INTO|COPY)\\s+'
    + `(?:IF\\s+NOT\\s+EXISTS\\s+)?(${namePattern}(?:\\.${namePattern})?)`, 'i')

const unquote = (name: string): string => name.split('.').map((part) => part.replace(/^"|"$/g, '')).join('.')

export const statementTable = (statement: string): string | null => {
    const match = tablePattern.exec(statement)

    if (match === null) {
        return null
    }

    const name = unquote(match[1])

    return name.startsWith('public.') ? name.slice('public.'.length) : name
}

const copyFromInput = (statement: string): boolean => /^COPY\b/i.test(statement)
    && /\bFROM\s+STDIN\b/i.test(statement)
    && ! /\bPROGRAM\b/i.test(statement)

export class ScriptGuard extends Transform {
    private state: State = 'normal'
    private previous = '\n'
    private beforePrevious = '\n'
    private statement = ''
    private tag = ''
    private closing = ''
    private depth = 0
    private meta = ''
    private metaAtLineStart = false
    private line = ''

    constructor(private readonly onStatement: (statement: string) => void) {
        super()
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
        try {
            for (const character of chunk.toString('latin1')) {
                this.consume(character)
            }

            done(null, chunk)
        } catch (error) {
            done(error as Error)
        }
    }

    override _flush(done: TransformCallback): void {
        try {
            if (this.state === 'meta') {
                this.finishMeta()
            }

            if (this.statement.trim() !== '') {
                this.endStatement()
            }

            done()
        } catch (error) {
            done(error as Error)
        }
    }

    private append(character: string): void {
        if (this.statement.length < statementLimit) {
            this.statement += character
        }
    }

    private endStatement(): void {
        const statement = this.statement.trim()
        this.statement = ''

        if (statement === '') {
            return
        }

        if (/^COPY\b/i.test(statement) && ! copyFromInput(statement)) {
            throw new InvalidRequestError('The SQL file may use COPY only with FROM stdin; it cannot read files '
                + 'or run programs')
        }

        this.onStatement(statement)

        if (copyFromInput(statement)) {
            this.state = 'copyStart'
        }
    }

    private finishMeta(): void {
        if (this.metaAtLineStart && allowedMeta.has(this.meta)) {
            this.state = 'metaLine'

            return
        }

        if (this.meta === 'connect' || this.meta === 'c') {
            throw new InvalidRequestError('The SQL file switches databases with \\connect; open the target database '
                + 'in Strata and import the file there instead')
        }

        throw new InvalidRequestError(`The SQL file contains the psql command \\${this.meta}; only plain SQL `
            + 'statements and COPY … FROM stdin data are imported')
    }

    private inBlock(): boolean {
        return this.state === 'block'
    }

    private startsDollarQuote(): boolean {
        return ! wordCharacter.test(this.previous)
    }

    private normal(character: string): void {
        if (character === '-' && this.previous === '-') {
            this.statement = this.statement.slice(0, -1)
            this.state = 'line'

            return
        }

        if (character === '*' && this.previous === '/') {
            this.statement = this.statement.slice(0, -1)
            this.state = 'block'
            this.depth = 1

            return
        }

        if (character === '\'') {
            this.state = /[Ee]/.test(this.previous) && ! identifierCharacter.test(this.beforePrevious)
                ? 'escapedString'
                : 'string'
            this.append(character)

            return
        }

        if (character === '"') {
            this.state = 'identifier'
            this.append(character)

            return
        }

        if (character === '$' && this.startsDollarQuote()) {
            this.state = 'tag'
            this.tag = '$'

            return
        }

        if (character === '\\') {
            this.state = 'meta'
            this.meta = ''
            this.metaAtLineStart = this.previous === '\n'

            return
        }

        if (character === ';') {
            this.endStatement()

            return
        }

        this.append(character)
    }

    private dollarTag(character: string): void {
        if (character === '$') {
            this.tag += '$'
            this.closing = ''
            this.state = 'dollar'
            this.append(this.tag)

            return
        }

        if (/[A-Za-z_]/.test(character) || (this.tag.length > 1 && /\d/.test(character))) {
            this.tag += character

            return
        }

        this.state = 'normal'
        this.append(this.tag)
        this.normal(character)
    }

    private consume(character: string): void {
        switch (this.state) {
            case 'normal':
                this.normal(character)

                if (this.inBlock()) {
                    character = ' '
                }

                break
            case 'string':
                if (character === '\'') {
                    this.state = 'normal'
                }

                break
            case 'escapedString':
                if (character === '\\') {
                    this.state = 'escape'
                } else if (character === '\'') {
                    this.state = 'normal'
                }

                break
            case 'escape':
                this.state = 'escapedString'
                break
            case 'identifier':
                this.append(character)

                if (character === '"') {
                    this.state = 'normal'
                }

                break
            case 'tag':
                this.dollarTag(character)
                break
            case 'dollar':
                this.closing = (this.closing + character).slice(-this.tag.length)

                if (this.closing === this.tag) {
                    this.state = 'normal'
                }

                break
            case 'line':
                if (character === '\n') {
                    this.state = 'normal'
                    this.append(' ')
                }

                break
            case 'block':
                if (character === '*' && this.previous === '/') {
                    this.depth += 1
                    character = ' '
                } else if (character === '/' && this.previous === '*') {
                    this.depth -= 1
                    character = ' '

                    if (this.depth === 0) {
                        this.state = 'normal'
                        this.append(' ')
                    }
                }

                break
            case 'meta':
                if (/[A-Za-z!?]/.test(character) && ! (this.meta === '!' || this.meta === '?')) {
                    this.meta += character
                } else {
                    this.meta = this.meta === '' ? character : this.meta
                    this.finishMeta()

                    if (character === '\n') {
                        this.state = 'normal'
                    }
                }

                break
            case 'metaLine':
                if (character === '\n') {
                    this.state = 'normal'
                }

                break
            case 'copyStart':
                if (character === '\n') {
                    this.state = 'copy'
                    this.line = ''
                }

                break
            case 'copy':
                if (character === '\n') {
                    if (this.line.replace(/\r$/, '') === '\\.') {
                        this.state = 'normal'
                    }

                    this.line = ''
                } else if (this.line.length < 3) {
                    this.line += character
                }

                break
        }

        this.beforePrevious = this.previous
        this.previous = character
    }
}
