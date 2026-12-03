import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const isMusl = (): boolean => {
    try {
        return /\/ld-musl-[^/\s]*\.so/.test(readFileSync('/proc/self/maps', 'latin1'))
    } catch {
        return false
    }
}

const platform = process.platform === 'linux' && isMusl() ? 'linuxmusl' : process.platform

const bundled = join(dirname(fileURLToPath(import.meta.url)), 'prebuilds', `${platform}-${process.arch}.node`)

const nativeBinding = existsSync(bundled) ? bundled : undefined

export const openDatabase = (path: string, options: Database.Options = {}): Database.Database => new Database(path, {
    ...options,
    nativeBinding,
})
