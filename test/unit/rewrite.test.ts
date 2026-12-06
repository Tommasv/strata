import { describe, expect, it } from 'vitest'
import {
    conditionRewrite,
    joinRewrite,
    notExistsRewrite,
    quotedValueRewrite,
    unionRewrite,
} from '../../src/advisor/rewrite.js'

describe('query rewrites', () => {
    it('turns NOT IN (SELECT …) into a correlated NOT EXISTS', () => {
        const sql = 'SELECT c.id FROM customers c WHERE c.id NOT IN (SELECT customer_id FROM orders WHERE status = '
            + '\'paid\') ORDER BY c.id'

        expect(notExistsRewrite(sql, 'mariadb')).toBe('SELECT `c`.`id` FROM `customers` AS `c` WHERE NOT EXISTS '
            + '(SELECT 1 FROM `orders` WHERE (`status` = \'paid\') AND `orders`.`customer_id` = `c`.`id`) '
            + 'ORDER BY `c`.`id` ASC')
        expect(notExistsRewrite('SELECT id FROM customers WHERE id NOT IN (SELECT customer_id FROM orders)',
            'postgres')).toBe('SELECT "id" FROM "customers" WHERE NOT EXISTS (SELECT 1 FROM "orders" WHERE '
            + '"orders"."customer_id" = "customers"."id")')
    })

    it('gives up where NOT EXISTS would not mean the same', () => {
        expect(notExistsRewrite('SELECT id FROM orders WHERE id NOT IN (SELECT id FROM orders WHERE total > 5)',
            'mariadb')).toBeNull()
        expect(notExistsRewrite('SELECT id FROM orders WHERE customer_id NOT IN (SELECT DISTINCT customer_id FROM '
            + 'blocked LIMIT 5)', 'mariadb')).toBeNull()
        expect(notExistsRewrite('SELECT id FROM orders WHERE status NOT IN (\'new\', \'paid\')', 'mariadb'))
            .toBeNull()
    })

    it('splits OR across columns into a UNION and keeps the other conditions in every branch', () => {
        expect(unionRewrite('SELECT id, total FROM orders WHERE (status = \'new\' OR customer_id = 5) AND total > 10',
            'sqlite')).toBe('SELECT "id", "total" FROM "orders" WHERE "status" = \'new\' AND "total" > 10 UNION '
            + 'SELECT "id", "total" FROM "orders" WHERE "customer_id" = 5 AND "total" > 10')
        expect(unionRewrite('SELECT id FROM orders WHERE status = \'new\' OR customer_id = 5 ORDER BY id', 'mariadb'))
            .toBeNull()
        expect(unionRewrite('SELECT id FROM orders WHERE (status = \'new\' OR customer_id = 5) AND (total > 1 OR '
            + 'id < 5)', 'mariadb')).toBeNull()
    })

    it('turns a correlated aggregate subquery into a grouped LEFT JOIN', () => {
        expect(joinRewrite('SELECT o.id, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id AND '
            + 'i.quantity > 1) AS items FROM orders o', 'postgres')).toBe('SELECT "o"."id", '
            + 'COALESCE("agg_1"."agg_value", 0) AS "items" FROM "orders" AS "o" LEFT JOIN (SELECT "i"."order_id" AS '
            + '"agg_key", COUNT(*) AS "agg_value" FROM "order_items" AS "i" WHERE "i"."quantity" > 1 GROUP BY '
            + '"i"."order_id") AS "agg_1" ON "agg_1"."agg_key" = "o"."id"')
        expect(joinRewrite('SELECT o.id, (SELECT MAX(i.price) FROM order_items i WHERE i.order_id = o.id OR '
            + 'i.order_id = o.customer_id) FROM orders o', 'mariadb')).toBeNull()
    })

    it('replaces a function around a column with the range condition and keeps the table alias', () => {
        expect(conditionRewrite('SELECT o.id FROM orders o WHERE DATE(o.created_at) = \'2025-01-01\'', 'mariadb',
            'created_at', 'DATE', '`created_at` >= \'2025-01-01\' AND `created_at` < \'2025-01-01\' + INTERVAL 1 DAY'))
            .toBe('SELECT `o`.`id` FROM `orders` AS `o` WHERE (`o`.`created_at` >= \'2025-01-01\' AND '
                + '`o`.`created_at` < \'2025-01-01\' + INTERVAL 1 DAY)')
        expect(conditionRewrite('SELECT id FROM orders WHERE DATE(created_at) = \'2025-01-01\'', 'sqlite',
            'created_at', 'DATE', '"created_at" >= \'2025-01-01\' AND "created_at" < date(\'2025-01-01\', \'+1 day\')'))
            .toBe('SELECT "id" FROM "orders" WHERE ("created_at" >= \'2025-01-01\' AND "created_at" < '
                + 'date(\'2025-01-01\', \'+1 day\'))')
    })

    it('quotes a number compared with a string column', () => {
        expect(quotedValueRewrite('SELECT id FROM customers WHERE phone = 123 AND id > 5', 'mariadb', 'phone'))
            .toBe('SELECT `id` FROM `customers` WHERE `phone` = \'123\' AND `id` > 5')
    })

    it('returns nothing for statements it cannot parse or that are not a single SELECT', () => {
        expect(unionRewrite('DELETE FROM orders WHERE status = \'new\' OR id = 5', 'mariadb')).toBeNull()
        expect(notExistsRewrite('SELECT FROM WHERE', 'mariadb')).toBeNull()
    })
})
