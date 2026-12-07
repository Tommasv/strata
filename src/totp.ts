import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const stepSeconds = 30

const digits = 6

export const base32Encode = (bytes: Buffer): string => {
    let bits = 0
    let value = 0
    let output = ''

    for (const byte of bytes) {
        value = (value << 8) | byte
        bits += 8

        while (bits >= 5) {
            output += alphabet[(value >>> (bits - 5)) & 31]
            bits -= 5
        }
    }

    if (bits > 0) {
        output += alphabet[(value << (5 - bits)) & 31]
    }

    return output
}

export const base32Decode = (text: string): Buffer => {
    const clean = text.toUpperCase().replace(/[\s=-]/g, '')
    let bits = 0
    let value = 0
    const output: number[] = []

    for (const char of clean) {
        const index = alphabet.indexOf(char)

        if (index === -1) {
            throw new Error('The secret is not valid base32')
        }

        value = (value << 5) | index
        bits += 5

        if (bits >= 8) {
            output.push((value >>> (bits - 8)) & 255)
            bits -= 8
        }
    }

    return Buffer.from(output)
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20))

export const totpCode = (secret: string, step: number): string => {
    const counter = Buffer.alloc(8)
    counter.writeBigUInt64BE(BigInt(step))
    const hmac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
    const offset = hmac[hmac.length - 1] & 15
    const binary = hmac.readUInt32BE(offset) & 0x7fffffff

    return String(binary % 10 ** digits).padStart(digits, '0')
}

export const currentStep = (now = Date.now()): number => Math.floor(now / 1000 / stepSeconds)

export const matchTotp = (secret: string, code: string, lastStep: number | null, now = Date.now()): number | null => {
    const clean = code.replace(/\s/g, '')

    if (! /^\d{6}$/.test(clean)) {
        return null
    }

    const step = currentStep(now)

    for (const candidate of [step - 1, step, step + 1]) {
        if ((lastStep === null || candidate > lastStep)
            && timingSafeEqual(Buffer.from(totpCode(secret, candidate)), Buffer.from(clean))) {
            return candidate
        }
    }

    return null
}

export const totpUri = (secret: string, account: string, issuer: string): string => {
    const label = encodeURIComponent(`${issuer}:${account}`)
    const query = new URLSearchParams({
        secret,
        issuer,
        algorithm: 'SHA1',
        digits: String(digits),
        period: String(stepSeconds),
    })

    return `otpauth://totp/${label}?${query.toString()}`
}

export const recoveryHash = (code: string): string => createHash('sha256')
    .update(code.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .digest('hex')

export const newRecoveryCodes = (count = 10): string[] => Array.from({
    length: count,
}, () => {
    const code = base32Encode(randomBytes(7)).toLowerCase().slice(0, 10)

    return `${code.slice(0, 5)}-${code.slice(5)}`
})
