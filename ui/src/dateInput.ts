export type DateKind = 'date' | 'datetime' | 'time'

export const pickerTypes: Record<DateKind, string> = {
    date: 'date',
    datetime: 'datetime-local',
    time: 'time',
}

export const dateKindOf = (dataType: string): DateKind | null => {
    const type = dataType.toLowerCase()

    if (type === 'date') {
        return 'date'
    }

    if (type.startsWith('timestamp') || type.startsWith('datetime')) {
        return 'datetime'
    }

    if (type.startsWith('time')) {
        return 'time'
    }

    return null
}

const datePattern = /^(\d{4}-\d{2}-\d{2})/
const dateTimePattern = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/
const timePattern = /^(\d{2}:\d{2}(?::\d{2})?)/

export const toPicker = (kind: DateKind, value: string | null): string => {
    const text = value?.trim() ?? ''

    if (kind === 'time') {
        return timePattern.exec(text)?.[1] ?? ''
    }

    const date = datePattern.exec(text)?.[1] ?? ''

    if (kind === 'date' || date === '') {
        return date
    }

    const dateTime = dateTimePattern.exec(text)

    return dateTime === null ? `${date}T00:00` : `${dateTime[1]}T${dateTime[2]}`
}

const withSeconds = (time: string): string => time.length === 5 ? `${time}:00` : time.slice(0, 8)

export const fromPicker = (kind: DateKind, value: string): string => {
    if (kind === 'date') {
        return value
    }

    if (kind === 'time') {
        return withSeconds(value)
    }

    const [date, time = '00:00'] = value.split('T')

    return `${date} ${withSeconds(time)}`
}
