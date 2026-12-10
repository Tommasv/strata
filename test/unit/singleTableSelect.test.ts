import { describe, expect, it } from 'vitest'
import { singleTableSelect } from '../../src/parse.js'

describe('single table selects', () => {
    it('recognises a plain select from one table', () => {
        expect(singleTableSelect('SELECT * FROM customers WHERE id > 3 ORDER BY id LIMIT 10', 'mysql')).toEqual({
            schema: null,
            table: 'customers',
            columns: null,
        })
        expect(singleTableSelect('SELECT id, email AS email FROM shop.customers', 'mysql')).toEqual({
            schema: 'shop',
            table: 'customers',
            columns: ['id', 'email'],
        })
        expect(singleTableSelect('SELECT id, name FROM sales.orders', 'postgres')).toEqual({
            schema: 'sales',
            table: 'orders',
            columns: ['id', 'name'],
        })
        expect(singleTableSelect('SELECT id, name FROM customers', 'sqlite')?.table).toBe('customers')
    })

    it('refuses joins, aliases, aggregates, grouping and unions', () => {
        for (const sql of [
            'SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id',
            'SELECT id, name AS label FROM customers',
            'SELECT COUNT(*) FROM customers',
            'SELECT country FROM customers GROUP BY country',
            'SELECT DISTINCT country FROM customers',
            'SELECT id FROM customers UNION SELECT id FROM orders',
            'SELECT id, LOWER(email) FROM customers',
            'SELECT * FROM (SELECT id FROM customers) AS inner_rows',
            'UPDATE customers SET name = \'x\'',
            'SELECT 1',
        ]) {
            expect(singleTableSelect(sql, 'mysql'), sql).toBeNull()
        }
    })
})
