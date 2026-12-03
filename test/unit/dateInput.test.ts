import { describe, expect, it } from 'vitest'
import { dateKindOf, fromPicker, toPicker } from '../../ui/src/dateInput.js'

describe('date input', () => {
    it('recognises date, date-time and time columns of every engine', () => {
        expect(['date', 'datetime', 'timestamp', 'timestamp with time zone', 'time', 'time without time zone',
            'varchar', 'int'].map(dateKindOf)).toEqual(['date', 'datetime', 'datetime', 'datetime', 'time', 'time',
            null, null])
    })

    it('turns a stored value into the picker format', () => {
        expect(toPicker('date', '2024-01-02')).toBe('2024-01-02')
        expect(toPicker('datetime', '2024-01-02 10:20:30')).toBe('2024-01-02T10:20:30')
        expect(toPicker('datetime', '2024-01-02 10:20:30+01')).toBe('2024-01-02T10:20:30')
        expect(toPicker('datetime', '2024-01-02')).toBe('2024-01-02T00:00')
        expect(toPicker('time', '08:15:00')).toBe('08:15:00')
        expect(toPicker('date', null)).toBe('')
        expect(toPicker('datetime', 'NOW()')).toBe('')
    })

    it('turns a picked value into the format the database expects', () => {
        expect(fromPicker('date', '2024-01-02')).toBe('2024-01-02')
        expect(fromPicker('datetime', '2024-01-02T10:20')).toBe('2024-01-02 10:20:00')
        expect(fromPicker('datetime', '2024-01-02T10:20:30.500')).toBe('2024-01-02 10:20:30')
        expect(fromPicker('time', '08:15')).toBe('08:15:00')
    })
})
