import { describe, expect, it } from 'vitest'
import { axisKind, defaultSetup, formatTick, niceTicks, timeLabels } from '../../ui/src/chart.js'

describe('result charts', () => {
    it('picks a category axis with bars and the first measure', () => {
        const rows = [
            {
                status: 'paid',
                orders: 10,
                revenue: '1200.50',
            },
            {
                status: 'new',
                orders: 4,
                revenue: null,
            },
        ]

        expect(defaultSetup(['status', 'orders', 'revenue'], rows)).toEqual({
            type: 'bar',
            x: 'status',
            series: ['orders'],
        })
    })

    it('draws dates as a line and needs a measure', () => {
        const rows = [
            {
                day: '2024-12-01',
                orders: 3,
            },
            {
                day: '2024-12-02',
                orders: 5,
            },
        ]

        expect(axisKind('day', rows)).toBe('time')
        expect(defaultSetup(['day', 'orders'], rows)?.type).toBe('line')
        expect(defaultSetup(['name'], [
            {
                name: 'a',
            },
        ])).toBeNull()
    })

    it('builds clean ticks from zero and formats them', () => {
        expect(niceTicks(3, 97)).toEqual([0, 20, 40, 60, 80, 100])
        expect(niceTicks(-12, 30)).toEqual([-20, -10, 0, 10, 20, 30])
        expect(formatTick(1250000, true)).toBe('1.3M')
        expect(formatTick(2500, false)).toBe('2,500')
        expect(timeLabels(['2024-12-02 10:00:00', '2024-12-02 11:30:00'])).toEqual(['10:00', '11:30'])
    })
})
