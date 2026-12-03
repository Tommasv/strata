import { describe, expect, it } from 'vitest'
import { boundValues, isSqlFunction, SqlCall, valueSlot } from '../../src/drivers/sqlCall.js'

describe('database functions in a statement', () => {
    const calls = {
        now: 'NOW()',
        currentDate: 'CURDATE()',
        currentTime: 'CURTIME()',
    }

    it('writes the function in place of a placeholder and binds only the other values', () => {
        const values = ['a', new SqlCall('now'), null]
        let next = 0
        const slots = values.map((value) => valueSlot(value, calls, () => `$${++next}`))

        expect(slots).toEqual(['$1', 'NOW()', '$2'])
        expect(boundValues(values)).toEqual(['a', null])
    })

    it('accepts only the known functions', () => {
        expect(isSqlFunction('currentTime')).toBe(true)
        expect(isSqlFunction('SLEEP(1)')).toBe(false)
        expect(isSqlFunction(undefined)).toBe(false)
    })
})
