export type Inline = {
    kind: 'text' | 'code' | 'strong'
    text: string
}

export type Block =
    | {
        kind: 'heading'
        level: number
        inline: Inline[]
    }
    | {
        kind: 'paragraph'
        inline: Inline[]
    }
    | {
        kind: 'list'
        ordered: boolean
        start: number
        items: Inline[][]
    }
    | {
        kind: 'code'
        language: string
        text: string
    }

export const inline = (text: string): Inline[] => text
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/)
    .filter((part) => part !== '')
    .map((part) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            return {
                kind: 'code',
                text: part.slice(1, -1),
            }
        }

        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            return {
                kind: 'strong',
                text: part.slice(2, -2),
            }
        }

        return {
            kind: 'text',
            text: part,
        }
    })

export const parseMarkdown = (source: string): Block[] => {
    const blocks: Block[] = []
    const lines = source.replace(/\r\n/g, '\n').split('\n')
    let paragraph: string[] = []
    let list: {
        ordered: boolean
        start: number
        items: Inline[][]
    } | null = null

    const flush = () => {
        if (paragraph.length > 0) {
            blocks.push({
                kind: 'paragraph',
                inline: inline(paragraph.join(' ')),
            })
            paragraph = []
        }

        if (list !== null) {
            blocks.push({
                kind: 'list',
                ...list,
            })
            list = null
        }
    }

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index]
        const fence = /^\s*```\s*([\w-]*)/.exec(line)

        if (fence !== null) {
            flush()
            const code: string[] = []
            index++

            while (index < lines.length && ! /^\s*```/.test(lines[index])) {
                code.push(lines[index])
                index++
            }

            blocks.push({
                kind: 'code',
                language: fence[1].toLowerCase(),
                text: code.join('\n'),
            })
            continue
        }

        const heading = /^(#{1,4})\s+(.*)$/.exec(line)

        if (heading !== null) {
            flush()
            blocks.push({
                kind: 'heading',
                level: heading[1].length,
                inline: inline(heading[2]),
            })
            continue
        }

        const item = /^\s*(?:([-*])|(\d+)[.)])\s+(.*)$/.exec(line)

        if (item !== null) {
            const ordered = item[2] !== undefined

            if (paragraph.length > 0 || (list !== null && list.ordered !== ordered)) {
                flush()
            }

            list ??= {
                ordered,
                start: ordered ? Number(item[2]) : 1,
                items: [],
            }
            list.items.push(inline(item[3]))
            continue
        }

        if (line.trim() === '') {
            flush()
            continue
        }

        if (list !== null && /^\s{2,}\S/.test(line)) {
            const last = list.items[list.items.length - 1]
            list.items[list.items.length - 1] = [
                ...last,
                ...inline(` ${line.trim()}`),
            ]
            continue
        }

        if (list !== null) {
            flush()
        }

        paragraph.push(line.trim())
    }

    flush()

    return blocks
}
