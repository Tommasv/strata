import { describe, expect, it } from 'vitest'
import { clampWidth, placeColumn } from '../../ui/src/columnOrder.js'

describe('grid column order', () => {
    it('drops a column before or after another one', () => {
        const columns = ['id', 'name', 'email', 'created_at']

        expect(placeColumn(columns, 'created_at', 'name', false)).toEqual(['id', 'created_at', 'name', 'email'])
        expect(placeColumn(columns, 'id', 'email', true)).toEqual(['name', 'email', 'id', 'created_at'])
        expect(placeColumn(columns, 'id', 'id', true)).toBe(columns)
        expect(placeColumn(columns, 'missing', 'id', true)).toBe(columns)
    })

    it('keeps widths in a usable range', () => {
        expect(clampWidth(12)).toBe(60)
        expect(clampWidth(240.4)).toBe(240)
        expect(clampWidth(5000)).toBe(1200)
    })
})
