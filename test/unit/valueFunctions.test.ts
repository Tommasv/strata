import bcrypt from 'bcryptjs'
import { describe, expect, it } from 'vitest'
import { applyValueFunction, hashArgon2id, isValueFunction } from '../../src/valueFunctions.js'

const password = 'Heslo-ž1'
const phpArgon2id = '$argon2id$v=19$m=65536,t=4,p=1$MDhOcDI0c2E1VHAxbnhXTQ$gV5+RWyhB74xGxUvvqwg0+Ou+bQI+8YzarrB4P519Hg'
const phpBcrypt = '$2y$12$abcdefghijklmnopqrstuuYIR79trlm08RT/HBNA0RFrgQfGnkS3C'

describe('value functions', () => {
    it('hashes like PHP password_hash with Argon2id', async () => {
        const salt = Buffer.from(phpArgon2id.split('$')[4], 'base64')

        expect(await hashArgon2id(password, salt)).toBe(phpArgon2id)
        expect(await applyValueFunction('argon2id', password)).toMatch(/^\$argon2id\$v=19\$m=65536,t=4,p=1\$/)
    })

    it('hashes with bcrypt like PHP crypt and uses the $2y$ prefix', async () => {
        expect(await bcrypt.hash(password, '$2b$12$abcdefghijklmnopqrstuu')).toBe(phpBcrypt.replace('$2y$', '$2b$'))

        const hash = await applyValueFunction('bcrypt', password)

        expect(hash).toMatch(/^\$2y\$12\$.{53}$/)
        expect(await bcrypt.compare(password, hash.replace('$2y$', '$2b$'))).toBe(true)
    })

    it('rejects values that bcrypt would truncate and empty values', async () => {
        await expect(applyValueFunction('bcrypt', 'x'.repeat(73))).rejects.toThrow('first 72 bytes')
        await expect(applyValueFunction('sha256', '')).rejects.toThrow('Enter a value to hash')
    })

    it('returns hex digests', async () => {
        expect(await applyValueFunction('md5', 'abc')).toBe('900150983cd24fb0d6963f7d28e17f72')
        expect(await applyValueFunction('sha1', 'abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d')
        expect(await applyValueFunction('sha256', 'abc'))
            .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    })

    it('generates a UUID without a value', async () => {
        expect(await applyValueFunction('uuid', ''))
            .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })

    it('knows only the listed functions', () => {
        expect(isValueFunction('bcrypt')).toBe(true)
        expect(isValueFunction('crc32')).toBe(false)
    })
})
