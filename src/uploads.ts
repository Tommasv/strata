import { randomUUID } from 'node:crypto'
import {
    createReadStream,
    createWriteStream,
    mkdirSync,
    readdirSync,
    rmSync,
    statfsSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ConflictError, InvalidRequestError, NotFoundError } from './drivers/errors.js'

export const chunkBytes = 16 * 1024 * 1024
const reserveBytes = 512 * 1024 * 1024
const staleMs = 24 * 3600 * 1000

type Upload = {
    id: string
    owner: string | null
    name: string
    size: number
    received: number
    path: string
    updatedAt: number
    writing: boolean
}

export type UploadView = {
    id: string
    name: string
    size: number
    received: number
}

const view = (upload: Upload): UploadView => ({
    id: upload.id,
    name: upload.name,
    size: upload.size,
    received: upload.received,
})

const sizeLabel = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`

export const createUploadStore = (directory: string, freeBytes = (path: string): number => {
    const stats = statfsSync(path)

    return stats.bavail * stats.bsize
}) => {
    const uploads = new Map<string, Upload>()

    rmSync(directory, {
        recursive: true,
        force: true,
    })
    mkdirSync(directory, {
        recursive: true,
    })

    const remove = (id: string): void => {
        const upload = uploads.get(id)

        if (upload === undefined) {
            return
        }

        uploads.delete(id)
        rmSync(upload.path, {
            force: true,
        })
    }

    const removeStale = (): void => {
        const now = Date.now()

        for (const upload of uploads.values()) {
            if (! upload.writing && now - upload.updatedAt > staleMs) {
                remove(upload.id)
            }
        }

        const known = new Set([...uploads.values()].map((upload) => upload.path))

        for (const file of readdirSync(directory)) {
            const path = join(directory, file)

            if (! known.has(path) && now - statSync(path).mtimeMs > staleMs) {
                rmSync(path, {
                    force: true,
                })
            }
        }
    }

    const find = (id: string, owner: string | null): Upload => {
        const upload = uploads.get(id)

        if (upload === undefined || upload.owner !== owner) {
            throw new NotFoundError('The upload does not exist or has expired; choose the file again')
        }

        return upload
    }

    const pending = (): number => [...uploads.values()]
        .reduce((total, upload) => total + upload.size - upload.received, 0)

    return {
        create: (owner: string | null, name: string, size: number): UploadView => {
            if (! Number.isSafeInteger(size) || size < 0) {
                throw new InvalidRequestError('Unknown file size')
            }

            removeStale()
            const free = freeBytes(directory) - pending()

            if (size + reserveBytes > free) {
                throw new InvalidRequestError(`The server has ${sizeLabel(Math.max(free, 0))} of free disk space and `
                    + `the file needs ${sizeLabel(size)}; free some space on the server and try again`)
            }

            const id = randomUUID()
            const upload: Upload = {
                id,
                owner,
                name: name.slice(0, 200),
                size,
                received: 0,
                path: join(directory, `${id}.part`),
                updatedAt: Date.now(),
                writing: false,
            }
            writeFileSync(upload.path, '')
            uploads.set(id, upload)

            return view(upload)
        },
        append: async (id: string, owner: string | null, offset: number, body: Readable): Promise<UploadView> => {
            const upload = find(id, owner)

            if (upload.writing || offset !== upload.received) {
                body.resume()
                throw new ConflictError(`The server has ${upload.received} bytes of this file`)
            }

            upload.writing = true
            let written = 0

            try {
                const counter = async function* (source: AsyncIterable<Buffer>) {
                    for await (const chunk of source) {
                        written += chunk.length

                        if (upload.received + written > upload.size) {
                            throw new InvalidRequestError('The chunk goes past the end of the file')
                        }

                        yield chunk
                    }
                }

                await pipeline(body, counter, createWriteStream(upload.path, {
                    flags: 'r+',
                    start: upload.received,
                }))
                upload.received += written
            } finally {
                upload.writing = false
                upload.updatedAt = Date.now()
            }

            return view(upload)
        },
        status: (id: string, owner: string | null): UploadView => view(find(id, owner)),
        open: (id: string, owner: string | null): Readable => {
            const upload = find(id, owner)

            if (upload.received !== upload.size) {
                throw new InvalidRequestError(`Only ${upload.received} of ${upload.size} bytes have arrived`)
            }

            uploads.delete(id)
            const stream = upload.size === 0 ? Readable.from([]) : createReadStream(upload.path, {
                end: upload.size - 1,
            })
            stream.once('close', () => rmSync(upload.path, {
                force: true,
            }))

            return stream
        },
        nameOf: (id: string, owner: string | null): string => find(id, owner).name,
        remove: (id: string, owner: string | null): void => {
            find(id, owner)
            remove(id)
        },
    }
}

export type UploadStore = ReturnType<typeof createUploadStore>
