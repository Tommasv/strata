import bcrypt from 'bcryptjs'
import { argon2, createHash, randomBytes, randomUUID } from 'node:crypto'
import { InvalidRequestError } from './drivers/errors.js'

export const valueFunctions = ['bcrypt', 'argon2id', 'md5', 'sha1', 'sha256', 'uuid'] as const

export type ValueFunction = typeof valueFunctions[number]

const bcryptCost = 12

const argon2Options = {
    memory: 65536,
    passes: 4,
    parallelism: 1,
    tagLength: 32,
}

const base64 = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '')

export const hashArgon2id = (value: string, nonce = randomBytes(16)): Promise<string> =>
    new Promise((resolve, reject) => {
        argon2('argon2id', {
            message: value,
            nonce,
            ...argon2Options,
        }, (error, tag) => {
            if (error !== null) {
                reject(error)

                return
            }

            resolve(`$argon2id$v=19$m=${argon2Options.memory},t=${argon2Options.passes},`
                + `p=${argon2Options.parallelism}$${base64(nonce)}$${base64(tag)}`)
        })
    })

const hashBcrypt = async (value: string): Promise<string> => {
    if (bcrypt.truncates(value)) {
        throw new InvalidRequestError('bcrypt uses only the first 72 bytes; use a shorter value or Argon2id')
    }

    const hash = await bcrypt.hash(value, bcryptCost)

    return hash.replace(/^\$2b\$/, '$2y$')
}

export const isValueFunction = (name: unknown): name is ValueFunction =>
    valueFunctions.includes(name as ValueFunction)

export const applyValueFunction = async (name: ValueFunction, value: string): Promise<string> => {
    if (name === 'uuid') {
        return randomUUID()
    }

    if (value === '') {
        throw new InvalidRequestError('Enter a value to hash')
    }

    if (name === 'bcrypt') {
        return hashBcrypt(value)
    }

    if (name === 'argon2id') {
        return hashArgon2id(value)
    }

    return createHash(name).update(value).digest('hex')
}
