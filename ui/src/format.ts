import type { CellValue } from './api'

export const bytes = (value: number): string => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let size = value
    let unit = 0

    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit++
    }

    return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export const count = (value: number): string => value.toLocaleString('en')

export const dateTime = (value: string): string => new Date(value).toLocaleString()

export const cell = (value: CellValue): string => {
    if (value === null) {
        return 'NULL'
    }

    if (typeof value === 'object') {
        return `0x${value.hex}${value.length > value.hex.length / 2 ? '…' : ''} (${bytes(value.length)})`
    }

    const text = String(value)

    return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

export const relativeTime = (value: string): string => {
    const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000)

    if (seconds < 45) {
        return 'just now'
    }

    const minutes = Math.round(seconds / 60)

    if (minutes < 60) {
        return `${minutes} min ago`
    }

    const hours = Math.round(minutes / 60)

    if (hours < 24) {
        return `${hours} h ago`
    }

    const days = Math.round(hours / 24)

    return days < 7 ? `${days} d ago` : new Date(value).toLocaleDateString()
}
