import { randomBytes } from 'node:crypto'
import { hashPassword } from './auth.js'
import { parseEmail, type Role, type UserConfig } from './config.js'
import type { SecretBox } from './secrets.js'
import { parseSsoProvider, SsoError, type RawSsoProvider, type SsoProvider } from './sso.js'
import type { Store } from './store.js'
import { matchTotp, newRecoveryCodes, recoveryHash } from './totp.js'

export type Account = UserConfig & {
    origin: 'file' | 'app'
}

type StoredUserData = {
    passwordHash: string | null
    access: Record<string, Role>
    admin: boolean
    email: string | null
}

type Security = {
    totpSecret: string | null
    totpLastStep: number | null
    recovery: string[]
    webauthnId: string | null
}

type StoredProvider = RawSsoProvider & {
    clientSecret: string | null
}

export class AccountError extends Error {
    readonly statusCode = 400
}

const emptySecurity: Security = {
    totpSecret: null,
    totpLastStep: null,
    recovery: [],
    webauthnId: null,
}

export const namePattern = /^[\w.@-]{1,64}$/

export const createAccounts = (options: {
    store: Store
    box: SecretBox
    fileUsers: () => UserConfig[]
    fileProviders: () => SsoProvider[]
    fileRequireSecondFactor: () => boolean | null
    connectionIds: () => string[]
}) => {
    const { store, box } = options

    const appUsers = (): Account[] => store.listUsers().map((row) => {
        const data = row.data as StoredUserData

        return {
            name: row.name,
            passwordHash: data.passwordHash,
            access: data.access,
            admin: data.admin,
            email: data.email,
            origin: 'app' as const,
        }
    })

    const list = (): Account[] => {
        const file = options.fileUsers().map((user) => ({
            ...user,
            origin: 'file' as const,
        }))
        const names = new Set(file.map((user) => user.name))

        return [...file, ...appUsers().filter((user) => ! names.has(user.name))]
    }

    const find = (name: string): Account | null => list().find((user) => user.name === name) ?? null

    const readAccess = (value: unknown): Record<string, Role> => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw new AccountError('Access must map connection ids (or *) to read or write')
        }

        const known = new Set(options.connectionIds())

        return Object.fromEntries(Object.entries(value).filter(([, role]) => role !== null && role !== '')
            .map(([connection, role]) => {
                if (connection !== '*' && ! known.has(connection)) {
                    throw new AccountError(`Connection ${connection} is not configured`)
                }

                if (role !== 'read' && role !== 'write') {
                    throw new AccountError(`The access to ${connection} must be read or write`)
                }

                return [connection, role as Role]
            }))
    }

    const readEmail = (value: unknown): string | null => {
        try {
            return parseEmail(value, 'The e-mail')
        } catch (error) {
            throw new AccountError((error as Error).message)
        }
    }

    const passwordHashOf = (password: unknown): string | null => {
        if (password === undefined || password === null || password === '') {
            return null
        }

        try {
            return hashPassword(String(password))
        } catch (error) {
            throw new AccountError((error as Error).message)
        }
    }

    const assertEmailFree = (email: string | null, except: string | null) => {
        if (email !== null && list().some((user) => user.email === email && user.name !== except)) {
            throw new AccountError(`Another user already has the e-mail ${email}`)
        }
    }

    const appUser = (name: string): Account => {
        const user = find(name)

        if (user === null) {
            throw new AccountError(`User ${name} does not exist`)
        }

        if (user.origin === 'file') {
            throw new AccountError(`User ${name} is defined in the connections file; change it there`)
        }

        return user
    }

    const assertAdminLeft = (without: string) => {
        if (! list().some((user) => user.admin && user.name !== without)) {
            throw new AccountError('Strata needs at least one administrator')
        }
    }

    const security = (name: string): Security => ({
        ...emptySecurity,
        ...(store.readSecurity(name) ?? {}) as Partial<Security>,
    })

    const writeSecurity = (name: string, change: Partial<Security>) => {
        store.writeSecurity(name, {
            ...security(name),
            ...change,
        })
    }

    const storedProviders = (): StoredProvider[] => (store.readSetting('sso') ?? []) as StoredProvider[]

    const toProvider = (stored: StoredProvider): SsoProvider => {
        let secret = {
            value: '',
            problem: null as string | null,
        }

        if (stored.clientSecret !== null) {
            try {
                secret.value = box.open(stored.clientSecret)
            } catch (error) {
                secret = {
                    value: '',
                    problem: (error as Error).message,
                }
            }
        }

        try {
            return parseSsoProvider(stored, secret, 'app', new Set(options.connectionIds()))
        } catch (error) {
            return {
                id: String(stored.id),
                label: String(stored.label ?? stored.id),
                type: stored.type === 'github' ? 'github' : 'oidc',
                issuer: String(stored.issuer ?? ''),
                clientId: String(stored.clientId ?? ''),
                clientSecret: '',
                scopes: String(stored.scopes ?? ''),
                allowedDomains: [],
                createUsers: false,
                newUserAccess: {},
                origin: 'app',
                problem: (error as Error).message,
            }
        }
    }

    const providers = (): SsoProvider[] => {
        const file = options.fileProviders()
        const ids = new Set(file.map((provider) => provider.id))

        return [...file, ...storedProviders().filter((item) => ! ids.has(String(item.id))).map(toProvider)]
    }

    const readProvider = (value: unknown, previous: StoredProvider | null): StoredProvider => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw new AccountError('The provider must be an object')
        }

        const raw = value as StoredProvider & {
            clientSecret?: unknown
        }
        const secret = typeof raw.clientSecret === 'string' && raw.clientSecret !== ''
            ? raw.clientSecret
            : null
        const stored: StoredProvider = {
            id: previous?.id ?? raw.id,
            label: raw.label,
            type: raw.type,
            issuer: raw.issuer,
            clientId: raw.clientId,
            scopes: raw.scopes,
            allowedDomains: raw.allowedDomains,
            createUsers: raw.createUsers === true,
            newUserAccess: raw.newUserAccess,
            clientSecret: secret === null ? previous?.clientSecret ?? null : box.seal(secret),
        }

        try {
            parseSsoProvider(stored, {
                value: 'checked',
                problem: null,
            }, 'app', new Set(options.connectionIds()))
        } catch (error) {
            throw new AccountError((error as SsoError).message)
        }

        if (stored.clientSecret === null) {
            throw new AccountError('The client secret is required')
        }

        return stored
    }

    return {
        list,
        find,
        findByEmail: (email: string): Account | null => list().find((user) => user.email === email) ?? null,
        signInRequired: (): boolean => list().length > 0,
        requireSecondFactor: (): boolean => options.fileRequireSecondFactor()
            ?? (store.readSetting('security') as {
                requireSecondFactor?: boolean
            } | null)?.requireSecondFactor === true,
        requireSecondFactorFixed: (): boolean => options.fileRequireSecondFactor() !== null,
        setRequireSecondFactor: (value: boolean): void => {
            if (options.fileRequireSecondFactor() !== null) {
                throw new AccountError('requireSecondFactor is set in the connections file')
            }

            store.writeSetting('security', {
                requireSecondFactor: value,
            })
        },
        createUser: (value: Record<string, unknown>): Account => {
            const name = String(value.name ?? '').trim()

            if (! namePattern.test(name)) {
                throw new AccountError('The name may contain only letters, digits, dot, @, dash and underscore')
            }

            if (find(name) !== null) {
                throw new AccountError(`User ${name} already exists`)
            }

            const email = readEmail(value.email)
            assertEmailFree(email, null)
            const data: StoredUserData = {
                passwordHash: passwordHashOf(value.password),
                access: readAccess(value.access ?? {}),
                admin: value.admin === true,
                email,
            }

            if (data.passwordHash === null && email === null) {
                throw new AccountError('Give the user a password, or an e-mail to sign in with a sign-in provider')
            }

            store.writeUser(name, data)

            return find(name) as Account
        },
        updateUser: (name: string, value: Record<string, unknown>): Account => {
            const user = appUser(name)
            const email = value.email === undefined ? user.email : readEmail(value.email)
            assertEmailFree(email, name)
            const admin = value.admin === undefined ? user.admin : value.admin === true

            if (user.admin && ! admin) {
                assertAdminLeft(name)
            }

            const newHash = passwordHashOf(value.password)
            const passwordHash = newHash ?? user.passwordHash

            if (passwordHash === null && email === null) {
                throw new AccountError('Give the user a password, or an e-mail to sign in with a sign-in provider')
            }

            store.writeUser(name, {
                passwordHash,
                access: value.access === undefined ? user.access : readAccess(value.access),
                admin,
                email,
            } satisfies StoredUserData)

            if (newHash !== null) {
                store.deleteUserSessions(name)
            }

            return find(name) as Account
        },
        changePassword: (name: string, password: string, keepSession: string | null): void => {
            const user = appUser(name)
            store.writeUser(name, {
                passwordHash: passwordHashOf(password),
                access: user.access,
                admin: user.admin,
                email: user.email,
            } satisfies StoredUserData)
            store.deleteUserSessions(name, keepSession)
        },
        deleteUser: (name: string): void => {
            const user = appUser(name)

            if (user.admin) {
                assertAdminLeft(name)
            }

            store.deleteUser(name)
        },
        createFromProvider: (provider: SsoProvider, email: string): Account => {
            const base = (email.split('@')[0] ?? 'user').replace(/[^\w.-]/g, '').slice(0, 48) || 'user'
            let name = base
            let suffix = 2

            while (find(name) !== null) {
                name = `${base}${suffix++}`
            }

            store.writeUser(name, {
                passwordHash: null,
                access: provider.newUserAccess,
                admin: false,
                email,
            } satisfies StoredUserData)

            return find(name) as Account
        },
        hasTotp: (name: string): boolean => security(name).totpSecret !== null,
        recoveryLeft: (name: string): number => security(name).recovery.length,
        hasSecondFactor: (name: string): boolean => security(name).totpSecret !== null
            || store.listPasskeys(name).length > 0,
        enableTotp: (name: string, secret: string, step: number): string[] => {
            const codes = newRecoveryCodes()
            writeSecurity(name, {
                totpSecret: box.seal(secret),
                totpLastStep: step,
                recovery: codes.map(recoveryHash),
            })

            return codes
        },
        disableTotp: (name: string): void => {
            writeSecurity(name, {
                totpSecret: null,
                totpLastStep: null,
                recovery: [],
            })
        },
        newRecoveryCodes: (name: string): string[] => {
            const codes = newRecoveryCodes()
            writeSecurity(name, {
                recovery: codes.map(recoveryHash),
            })

            return codes
        },
        checkCode: (name: string, code: string): 'totp' | 'recovery' | null => {
            const current = security(name)

            if (current.totpSecret !== null) {
                const step = matchTotp(box.open(current.totpSecret), code, current.totpLastStep)

                if (step !== null) {
                    writeSecurity(name, {
                        totpLastStep: step,
                    })

                    return 'totp'
                }
            }

            const hash = recoveryHash(code)

            if (current.recovery.includes(hash)) {
                writeSecurity(name, {
                    recovery: current.recovery.filter((item) => item !== hash),
                })

                return 'recovery'
            }

            return null
        },
        resetSecondFactor: (name: string): void => {
            writeSecurity(name, {
                totpSecret: null,
                totpLastStep: null,
                recovery: [],
            })
            store.deletePasskeys(name)
            store.deleteUserSessions(name)
        },
        webauthnId: (name: string): string => {
            const current = security(name).webauthnId

            if (current !== null) {
                return current
            }

            const id = randomBytes(32).toString('base64url')
            writeSecurity(name, {
                webauthnId: id,
            })

            return id
        },
        providers,
        provider: (id: string): SsoProvider | null => providers().find((item) => item.id === id) ?? null,
        storedProviders,
        createProvider: (value: unknown): void => {
            const stored = readProvider(value, null)

            if (providers().some((item) => item.id === stored.id)) {
                throw new AccountError(`A sign-in provider ${String(stored.id)} already exists`)
            }

            store.writeSetting('sso', [...storedProviders(), stored])
        },
        updateProvider: (id: string, value: unknown): void => {
            const previous = storedProviders().find((item) => item.id === id)

            if (previous === undefined) {
                throw new AccountError(options.fileProviders().some((item) => item.id === id)
                    ? `Sign-in provider ${id} is defined in the connections file; change it there`
                    : `Sign-in provider ${id} does not exist`)
            }

            const stored = readProvider(value, previous)
            store.writeSetting('sso', storedProviders().map((item) => item.id === id ? stored : item))
        },
        deleteProvider: (id: string): void => {
            if (! storedProviders().some((item) => item.id === id)) {
                throw new AccountError(`Sign-in provider ${id} cannot be deleted here`)
            }

            store.writeSetting('sso', storedProviders().filter((item) => item.id !== id))
            store.deleteProviderIdentities(id)
        },
    }
}

export type Accounts = ReturnType<typeof createAccounts>
