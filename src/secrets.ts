import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type SecretBox = {
    seal: (value: string) => string
    open: (sealed: string) => string
}

const prefix = 'v1.'

const loadKey = (dataDir: string): Buffer => {
    const path = join(dataDir, 'secret.key')

    if (! existsSync(path)) {
        mkdirSync(dataDir, {
            recursive: true,
        })

        try {
            writeFileSync(path, `${randomBytes(32).toString('base64')}\n`, {
                mode: 0o600,
                flag: 'wx',
            })
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error
            }
        }
    }

    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')

    if (key.length !== 32) {
        throw new Error(`${path} must hold 32 random bytes in base64`)
    }

    return key
}

export const createSecretBox = (dataDir: string): SecretBox => {
    const key = loadKey(dataDir)

    return {
        seal: (value) => {
            const iv = randomBytes(12)
            const cipher = createCipheriv('aes-256-gcm', key, iv)
            const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])

            return prefix + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
        },
        open: (sealed) => {
            if (! sealed.startsWith(prefix)) {
                throw new Error('A stored secret has an unknown format')
            }

            const data = Buffer.from(sealed.slice(prefix.length), 'base64')

            try {
                const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
                decipher.setAuthTag(data.subarray(12, 28))

                return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
            } catch {
                throw new Error('A stored secret cannot be decrypted; secret.key in the data directory has changed')
            }
        },
    }
}
