import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { describe, expect, it, vi } from 'vitest'
import { createUploadStore } from '../../src/uploads.js'

const directory = () => join(mkdtempSync(join(tmpdir(), 'strata-uploads-')), 'uploads')

describe('uploads in chunks', () => {
    it('joins chunks in order, resumes from what arrived and removes the file once read', async () => {
        const path = directory()
        const store = createUploadStore(path, () => 10 * 1024 ** 3)
        const upload = store.create('alice', 'dump.sql', 11)

        await store.append(upload.id, 'alice', 0, Readable.from([Buffer.from('hello ')]))
        await expect(store.append(upload.id, 'alice', 0, Readable.from([Buffer.from('again')])))
            .rejects.toThrow('The server has 6 bytes of this file')
        expect(() => store.open(upload.id, 'alice')).toThrow('Only 6 of 11 bytes have arrived')

        await store.append(upload.id, 'alice', 6, Readable.from([Buffer.from('world')]))
        expect(store.status(upload.id, 'alice').received).toBe(11)

        const stream = store.open(upload.id, 'alice')

        expect(await text(stream)).toBe('hello world')
        await vi.waitFor(() => expect(readdirSync(path)).toEqual([]))
    })

    it('keeps uploads apart per user and refuses chunks past the end of the file', async () => {
        const store = createUploadStore(directory(), () => 10 * 1024 ** 3)
        const upload = store.create('alice', 'a.sql', 3)

        expect(() => store.status(upload.id, 'bob')).toThrow('The upload does not exist')
        await expect(store.append(upload.id, 'alice', 0, Readable.from([Buffer.from('four')])))
            .rejects.toThrow('The chunk goes past the end of the file')
    })

    it('refuses a file the server has no disk space for', () => {
        const path = directory()
        const store = createUploadStore(path, () => 2 * 1024 ** 3)

        expect(() => store.create(null, 'big.sql', 3 * 1024 ** 3))
            .toThrow('The server has 2.0 GB of free disk space and the file needs 3.0 GB')
        expect(existsSync(path)).toBe(true)
    })
})
