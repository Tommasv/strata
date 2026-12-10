import { describe, expect, it } from 'vitest'
import { accessOf } from '../../src/drivers/mariadb/users.js'
import { shownSql, step, userChange } from '../../src/drivers/users.js'

describe('database users', () => {
    it('sums up MariaDB grants per database', () => {
        expect(accessOf([
            "GRANT USAGE ON *.* TO `app`@`%` IDENTIFIED BY PASSWORD '*AB'",
            'GRANT SELECT, INSERT, UPDATE, DELETE ON `shop\\_dev`.* TO `app`@`%`',
            'GRANT SELECT ON `blog`.* TO `app`@`%`',
            'GRANT ALL PRIVILEGES ON `wiki`.* TO `app`@`%` WITH GRANT OPTION',
            'GRANT SELECT, CREATE ON `misc`.* TO `app`@`%`',
            'GRANT SELECT (`email`) ON `crm`.`people` TO `app`@`%`',
        ])).toEqual({
            superuser: false,
            databases: [
                {
                    database: 'blog',
                    level: 'read',
                    privileges: ['SELECT'],
                },
                {
                    database: 'crm',
                    level: 'custom',
                    privileges: ['SELECT (`email`) on people'],
                },
                {
                    database: 'misc',
                    level: 'custom',
                    privileges: ['SELECT', 'CREATE'],
                },
                {
                    database: 'shop_dev',
                    level: 'write',
                    privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
                },
                {
                    database: 'wiki',
                    level: 'full',
                    privileges: ['ALL PRIVILEGES'],
                },
            ],
        })
        expect(accessOf(['GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION']).superuser).toBe(true)
    })

    it('validates user changes', () => {
        expect(userChange({
            action: 'create',
            name: ' app ',
            password: 'secret',
            database: 'shop',
            level: 'read',
        }, true)).toEqual({
            action: 'create',
            name: 'app',
            host: '%',
            password: 'secret',
            database: 'shop',
            level: 'read',
        })
        expect(userChange({
            action: 'grant',
            name: 'app',
            host: 'example.test',
            database: 'shop',
            level: 'none',
        }, false)).toMatchObject({
            host: null,
            level: 'none',
        })
        expect(() => userChange({
            action: 'drop',
            name: "app'; DROP USER root; --",
        }, true)).toThrow('Invalid user name')
        expect(() => userChange({
            action: 'drop',
            name: 'app',
            host: "%' OR 1",
        }, true)).toThrow('Invalid host')
        expect(() => userChange({
            action: 'password',
            name: 'app',
            password: '',
        }, true)).toThrow('Enter a password')
        expect(() => userChange({
            action: 'create',
            name: 'app',
            password: 'x',
            database: 'shop',
            level: 'none',
        }, true)).toThrow('Choose read')
        expect(() => userChange({
            action: 'rename',
            name: 'app',
        }, true)).toThrow('Unknown user change')
    })

    it('marks the database each statement runs in', () => {
        expect(shownSql([
            step('REVOKE ALL ON DATABASE "shop" FROM "app"'),
            step('GRANT USAGE ON SCHEMA "public" TO "app"', undefined, 'shop'),
            step('GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "app"', undefined, 'shop'),
            step('DROP ROLE "app"'),
        ])).toBe([
            'REVOKE ALL ON DATABASE "shop" FROM "app";',
            '-- in database shop',
            'GRANT USAGE ON SCHEMA "public" TO "app";',
            'GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "app";',
            '-- on the server',
            'DROP ROLE "app";',
        ].join('\n'))
    })
})
