import { describe, expect, it } from 'vitest'
import { objectKindOf, planObjectChange, triggerTiming, type ObjectRules } from '../../src/drivers/objects.js'
import type { DbObject, ObjectChange } from '../../src/drivers/types.js'

const view: DbObject = {
    kind: 'view',
    key: 'paid_orders',
    name: 'paid_orders',
    schema: null,
    table: null,
    detail: '',
    sql: 'CREATE VIEW paid_orders AS SELECT 1',
    hiddenBecause: null,
    dropSql: 'DROP VIEW `shop`.`paid_orders`',
}

const mariadb: ObjectRules = {
    dialect: 'mariadb',
    kinds: ['view', 'trigger', 'procedure', 'function', 'event'],
    replaceable: ['view', 'trigger', 'procedure', 'function', 'event'],
    schema: 'shop',
}

const postgres: ObjectRules = {
    dialect: 'postgres',
    kinds: ['view', 'trigger', 'function', 'procedure'],
    replaceable: ['view', 'function', 'procedure', 'trigger'],
}

const sqlite: ObjectRules = {
    dialect: 'sqlite',
    kinds: ['view', 'trigger'],
    replaceable: [],
}

const created = (sql: string, rules: ObjectRules, kind: ObjectChange['kind'] = 'view'): string[] =>
    planObjectChange([], {
        action: 'create',
        kind,
        sql,
    }, rules).statements

const replaced = (sql: string, rules: ObjectRules, current: DbObject = view) => planObjectChange([current], {
    action: 'replace',
    kind: current.kind,
    key: current.key,
    sql,
}, rules)

describe('database objects', () => {
    it('recognises the kind of a CREATE statement', () => {
        expect(objectKindOf('CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW v AS SELECT 1'))
            .toBe('view')
        expect(objectKindOf('create or replace function f() returns int return 1')).toBe('function')
        expect(objectKindOf('CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x', 'postgres')).toBe('trigger')
        expect(objectKindOf('CREATE MATERIALIZED VIEW m AS SELECT 1', 'postgres')).toBe('view')
        expect(objectKindOf('-- unpaid\n/* invoices */ CREATE VIEW v AS SELECT 1')).toBe('view')
        expect(objectKindOf('/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`%`*/ /*!50003 TRIGGER t AFTER INSERT ON x'))
            .toBe('trigger')
        expect(objectKindOf('DROP TABLE orders')).toBeNull()
        expect(triggerTiming('CREATE TRIGGER t after update of status on orders FOR EACH ROW'))
            .toBe('AFTER UPDATE OF status')
        expect(triggerTiming('CREATE TRIGGER t BEFORE INSERT OR DELETE ON orders')).toBe('BEFORE INSERT OR DELETE')
    })

    it('accepts one statement with its comments, semicolons, bodies and delimiters', () => {
        expect(created(' CREATE VIEW v AS SELECT 2; ', mariadb)).toEqual(['CREATE VIEW v AS SELECT 2'])
        expect(created('-- note\nCREATE VIEW v AS SELECT \'a;b\'; -- trailing\n', mariadb))
            .toEqual(['CREATE VIEW v AS SELECT \'a;b\''])
        expect(created('CREATE PROCEDURE p()\nBEGIN\n    SELECT 1;\n    SELECT 2;\nEND;', mariadb, 'procedure'))
            .toEqual(['CREATE PROCEDURE p()\nBEGIN\n    SELECT 1;\n    SELECT 2;\nEND'])
        expect(created('DELIMITER //\nCREATE PROCEDURE p()\nBEGIN\n    SELECT 1;\nEND //\nDELIMITER ;\n', mariadb,
            'procedure')).toEqual(['CREATE PROCEDURE p()\nBEGIN\n    SELECT 1;\nEND'])
        expect(created('DELIMITER $$\nCREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; END$$',
            mariadb, 'trigger')).toEqual(['CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; END'])
        expect(created('CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;', postgres,
            'function')).toEqual(['CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$'])
        expect(created('/* note */ CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 1; SELECT 2; END; -- done',
            sqlite, 'trigger')).toEqual(['CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 1; SELECT 2; END'])
    })

    it('refuses anything but a single CREATE of the chosen kind', () => {
        const refused = 'Write a single CREATE VIEW statement'

        expect(() => created('CREATE VIEW v AS SELECT 1; DROP TABLE customers', mariadb)).toThrow(refused)
        expect(() => created('CREATE VIEW v AS SELECT 1; DROP TABLE customers', postgres)).toThrow(refused)
        expect(() => created('CREATE VIEW v AS SELECT 1; CREATE TABLE sneaky (id int)', sqlite)).toThrow(refused)
        expect(() => created('DELIMITER //\nCREATE VIEW v AS SELECT 1//\nDROP TABLE x//', mariadb)).toThrow(refused)
        expect(() => created('DELETE FROM orders', mariadb)).toThrow(refused)
        expect(() => created('-- only a comment', postgres)).toThrow(refused)
        expect(() => created('CREATE FUNCTION f() RETURNS int RETURN 1', postgres)).toThrow(refused)
        expect(() => created('CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1', sqlite, 'event'))
            .toThrow('This database has no events')
    })

    it('replaces in place only the same object and drops otherwise', () => {
        const trigger: DbObject = {
            ...view,
            kind: 'trigger',
            key: 'stock',
            name: 'stock',
            table: 'order_items',
            sql: 'CREATE TRIGGER stock AFTER INSERT ON order_items FOR EACH ROW SET @x = 1',
            dropSql: 'DROP TRIGGER `shop`.`stock`',
        }
        const pgView: DbObject = {
            ...view,
            key: 'public.paid_orders',
            schema: 'public',
            dropSql: 'DROP VIEW "public"."paid_orders"',
        }

        expect(replaced('CREATE VIEW paid_orders AS SELECT 2', mariadb)).toMatchObject({
            statements: ['CREATE OR REPLACE VIEW paid_orders AS SELECT 2'],
            replaced: null,
            fallback: null,
            restore: null,
        })
        expect(replaced('CREATE DEFINER=`root`@`%` VIEW `shop`.`paid_orders` AS SELECT 2', mariadb).statements)
            .toEqual(['CREATE OR REPLACE DEFINER=`root`@`%` VIEW `shop`.`paid_orders` AS SELECT 2'])
        expect(replaced('CREATE VIEW open_orders AS SELECT 2', mariadb)).toMatchObject({
            statements: [view.dropSql, 'CREATE VIEW open_orders AS SELECT 2'],
            restore: view.sql,
        })
        expect(replaced('CREATE OR REPLACE VIEW open_orders AS SELECT 2', mariadb).statements)
            .toEqual([view.dropSql, 'CREATE VIEW open_orders AS SELECT 2'])
        expect(replaced('CREATE VIEW other.paid_orders AS SELECT 2', mariadb).statements[0]).toBe(view.dropSql)
        expect(replaced('CREATE TRIGGER stock AFTER INSERT ON order_items FOR EACH ROW SET @x = 2', mariadb, trigger)
            .statements).toEqual([
            'CREATE OR REPLACE TRIGGER stock AFTER INSERT ON order_items FOR EACH ROW SET @x = 2',
        ])
        expect(replaced('CREATE TRIGGER stock AFTER INSERT ON orders FOR EACH ROW SET @x = 2', mariadb, trigger)
            .statements[0]).toBe(trigger.dropSql)
        expect(replaced('CREATE VIEW IF NOT EXISTS paid_orders AS SELECT 2', mariadb)).toMatchObject({
            statements: [view.dropSql, 'CREATE VIEW IF NOT EXISTS paid_orders AS SELECT 2'],
            restore: view.sql,
        })
        expect(replaced('create view Paid_Orders as select 2', postgres, pgView)).toMatchObject({
            statements: ['CREATE OR REPLACE view Paid_Orders as select 2'],
            replaced: pgView.dropSql,
            fallback: [pgView.dropSql, 'create view Paid_Orders as select 2'],
            kind: 'view',
            key: 'public.paid_orders',
        })
        expect(replaced('CREATE VIEW "Paid_Orders" AS SELECT 2', postgres, pgView).statements[0])
            .toBe(pgView.dropSql)
        expect(replaced('CREATE MATERIALIZED VIEW paid_orders AS SELECT 2', postgres, pgView)).toMatchObject({
            statements: [pgView.dropSql, 'CREATE MATERIALIZED VIEW paid_orders AS SELECT 2'],
            restore: null,
        })
        expect(replaced('CREATE VIEW paid_orders AS SELECT 2', sqlite).statements)
            .toEqual([view.dropSql, 'CREATE VIEW paid_orders AS SELECT 2'])
        expect(() => replaced('CREATE VIEW open_orders AS SELECT 2', mariadb, {
            ...view,
            sql: null,
        })).toThrow('hidden from this user')
        expect(replaced('CREATE VIEW paid_orders AS SELECT 2', mariadb, {
            ...view,
            sql: null,
        }).statements).toEqual(['CREATE OR REPLACE VIEW paid_orders AS SELECT 2'])
        expect(planObjectChange([view], {
            action: 'drop',
            kind: 'view',
            key: 'paid_orders',
        }, mariadb)).toMatchObject({
            statements: [view.dropSql],
            destructive: true,
        })
        expect(() => planObjectChange([view], {
            action: 'drop',
            kind: 'view',
            key: 'missing',
        }, mariadb)).toThrow('does not exist')
    })
})
