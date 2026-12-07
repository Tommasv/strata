import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'

const sha256 = (data: Buffer): Buffer => createHash('sha256').update(data).digest()

const b64 = (data: Buffer): string => isoBase64URL.fromBuffer(new Uint8Array(data))

export const softAuthenticator = (origin: string) => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
    })
    const id = randomBytes(16)
    const rpId = new URL(origin).hostname
    let counter = 0
    let userHandle = ''

    const coseKey = (key: KeyObject): Uint8Array => {
        const jwk = key.export({
            format: 'jwk',
        })

        return isoCBOR.encode(new Map<number, number | Uint8Array>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, new Uint8Array(Buffer.from(String(jwk.x), 'base64url'))],
            [-3, new Uint8Array(Buffer.from(String(jwk.y), 'base64url'))],
        ]))
    }

    const clientData = (type: string, challenge: string, actualOrigin: string): Buffer => Buffer.from(JSON.stringify({
        type,
        challenge,
        origin: actualOrigin,
        crossOrigin: false,
    }))

    const counterBytes = (): Buffer => {
        const bytes = Buffer.alloc(4)
        bytes.writeUInt32BE(counter)

        return bytes
    }

    return {
        id: b64(id),
        register: (options: {
            challenge: string
            user: {
                id: string
            }
        }, actualOrigin = origin) => {
            userHandle = options.user.id
            const idLength = Buffer.alloc(2)
            idLength.writeUInt16BE(id.length)
            const authData = Buffer.concat([
                sha256(Buffer.from(rpId)),
                Buffer.from([0x45]),
                counterBytes(),
                Buffer.alloc(16),
                idLength,
                id,
                Buffer.from(coseKey(publicKey)),
            ])
            const attestation = isoCBOR.encode(new Map<string, unknown>([
                ['fmt', 'none'],
                ['attStmt', new Map()],
                ['authData', new Uint8Array(authData)],
            ]) as never)

            return {
                id: b64(id),
                rawId: b64(id),
                type: 'public-key',
                response: {
                    clientDataJSON: b64(clientData('webauthn.create', options.challenge, actualOrigin)),
                    attestationObject: b64(Buffer.from(attestation)),
                    transports: ['internal'],
                },
                clientExtensionResults: {},
            }
        },
        authenticate: (options: {
            challenge: string
        }, actualOrigin = origin) => {
            counter += 1
            const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x05]), counterBytes()])
            const data = clientData('webauthn.get', options.challenge, actualOrigin)
            const signature = sign('sha256', Buffer.concat([authData, sha256(data)]), privateKey)

            return {
                id: b64(id),
                rawId: b64(id),
                type: 'public-key',
                response: {
                    clientDataJSON: b64(data),
                    authenticatorData: b64(authData),
                    signature: b64(signature),
                    userHandle,
                },
                clientExtensionResults: {},
            }
        },
    }
}
