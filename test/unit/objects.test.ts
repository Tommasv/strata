import { describe, expect, it } from 'vitest'
import { objectKindOf, planObjectChange, triggerTiming } from '../../src/drivers/objects.js'
import type { DbObject } from '../../src/drivers/types.js'

const view: DbObject = {
    kind: 'view',
    key: 'paid_orders',
    name: 'paid_orders',
    schema: null,
    table: null,
    detail: '',
    sql: 'CREATE VIEW paid_orders AS SELECT 1',
    dropSql: 'DROP VIEW `shop`.`paid_orders`',
}

describe('database objects', () => {
    it('recognises the kind of a CREATE statement', () => {
        expect(objectKindOf('CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW v AS SELECT 1'))
            .toBe('view')
        expect(objectKindOf('create or replace function f() returns int return 1')).toBe('function')
        expect(objectKindOf('CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x')).toBe('trigger')
        expect(objectKindOf('CREATE MATERIALIZED VIEW m AS SELECT 1')).toBe('view')
        expect(objectKindOf('DROP TABLE orders')).toBeNull()
        expect(triggerTiming('CREATE TRIGGER t AFTER UPDATE OF status ON orders FOR EACH ROW'))
            .toBe('AFTER UPDATE OF STATUS')
    })

    it('plans creating, replacing and dropping', () => {
        const kinds = ['view', 'trigger'] as const

        expect(planObjectChange([view], {
            action: 'create',
            kind: 'view',
            sql: ' CREATE VIEW v AS SELECT 2; ',
        }, [...kinds]).statements).toEqual(['CREATE VIEW v AS SELECT 2'])
        expect(planObjectChange([view], {
            action: 'replace',
            kind: 'view',
            key: 'paid_orders',
            sql: 'CREATE VIEW paid_orders AS SELECT 2',
        }, [...kinds])).toMatchObject({
            statements: ['DROP VIEW `shop`.`paid_orders`', 'CREATE VIEW paid_orders AS SELECT 2'],
            destructive: false,
            restore: view.sql,
        })
        expect(planObjectChange([view], {
            action: 'drop',
            kind: 'view',
            key: 'paid_orders',
        }, [...kinds]).destructive).toBe(true)
        expect(() => planObjectChange([view], {
            action: 'create',
            kind: 'view',
            sql: 'DELETE FROM orders',
        }, [...kinds])).toThrow('Write a single CREATE VIEW statement')
        expect(() => planObjectChange([view], {
            action: 'create',
            kind: 'event',
            sql: 'CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1',
        }, [...kinds])).toThrow('This database has no events')
    })
})
