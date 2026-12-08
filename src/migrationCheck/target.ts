import { InvalidRequestError } from '../drivers/errors.js'

export type Flavor = 'mariadb' | 'mysql'

export type Version = [number, number, number]

export type ServerTarget = {
    flavor: Flavor
    version: Version
    label: string
}

const versionOf = (text: string): Version | null => {
    const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)

    return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

const labelOf = (flavor: Flavor, version: Version): string =>
    `${flavor === 'mariadb' ? 'MariaDB' : 'MySQL'} ${version.join('.')}`

export const targetFromServer = (serverVersion: string): ServerTarget => {
    const flavor: Flavor = /mariadb/i.test(serverVersion) ? 'mariadb' : 'mysql'
    const version = versionOf(serverVersion) ?? [0, 0, 0]

    return {
        flavor,
        version,
        label: labelOf(flavor, version),
    }
}

export const parseTarget = (text: string): ServerTarget => {
    const match = /^(mariadb|mysql)[:\s-]*(\d+(?:\.\d+){0,2})$/i.exec(text.trim())

    if (match === null) {
        throw new InvalidRequestError('Give the server as mariadb:<version> or mysql:<version>, for example '
            + `mariadb:10.11 or mysql:8.4, not ${text}`)
    }

    const flavor = match[1].toLowerCase() as Flavor
    const parts = match[2].split('.')
    const version = versionOf(parts.length === 1 ? `${match[2]}.0` : match[2]) as Version

    if (parts.length < 3) {
        version[2] = 999
    }

    return {
        flavor,
        version,
        label: `${flavor === 'mariadb' ? 'MariaDB' : 'MySQL'} ${match[2]}`,
    }
}

export const atLeast = (version: Version, since: Version): boolean => {
    for (const index of [0, 1, 2]) {
        if (version[index] !== since[index]) {
            return version[index] > since[index]
        }
    }

    return true
}
