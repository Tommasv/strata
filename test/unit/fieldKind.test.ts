import { describe, expect, it } from 'vitest'
import { listedOptions } from '../../src/drivers/mariadb/introspect.js'
import {
    acceptsHash,
    acceptsUuid,
    booleanValues,
    fieldKindOf,
    isDatabaseFunction,
    joinSet,
    type FieldColumn,
    labelColumnOf,
    splitSet,
} from '../../ui/src/fieldKind.js'

const column = (dataType: string, columnType: string, options?: string[]): FieldColumn => ({
    name: dataType,
    dataType,
    columnType,
    ...options === undefined ? {} : {
        options,
    },
})

describe('row form fields', () => {
    it('picks a control from the column type', () => {
        expect([
            column('enum', 'enum(\'a\',\'b\')', ['a', 'b']),
            column('set', 'set(\'a\',\'b\')', ['a', 'b']),
            column('enum', 'mood', ['sad', 'ok']),
            column('tinyint', 'tinyint(1)'),
            column('boolean', 'boolean'),
            column('tinyint', 'tinyint(4)'),
            column('datetime', 'datetime'),
            column('text', 'text'),
            column('json', 'jsonb'),
            column('varchar', 'varchar(255)'),
            column('blob', 'blob'),
            column('bytea', 'bytea'),
            column('blob', 'ANY'),
        ].map(fieldKindOf)).toEqual(['enum', 'set', 'enum', 'boolean', 'boolean', 'text', 'date', 'longText',
            'longText', 'text', 'binary', 'binary', 'text'])
    })

    it('recognises the functions the database evaluates itself', () => {
        expect(['now', 'currentDate', 'currentTime', 'uuid', 'bcrypt', ''].map(isDatabaseFunction))
            .toEqual([true, true, true, false, false, false])
    })

    it('writes booleans the way each engine stores them', () => {
        expect(booleanValues(true)).toEqual(['true', 'false'])
        expect(booleanValues(false)).toEqual(['1', '0'])
    })

    it('offers hashes for text and UUIDs for columns long enough', () => {
        expect(acceptsHash(column('varchar', 'varchar(255)'))).toBe(true)
        expect(acceptsHash(column('enum', 'enum(\'a\')', ['a']))).toBe(false)
        expect(acceptsHash(column('int', 'int(11)'))).toBe(false)
        expect(acceptsUuid(column('uuid', 'uuid'))).toBe(true)
        expect(acceptsUuid(column('char', 'char(36)'))).toBe(true)
        expect(acceptsUuid(column('varchar', 'varchar(20)'))).toBe(false)
    })

    it('splits and joins set values in the order of the definition', () => {
        expect(splitSet('b,a')).toEqual(['b', 'a'])
        expect(splitSet('')).toEqual([])
        expect(joinSet(['a', 'b', 'c'], ['c', 'a'])).toBe('a,c')
    })

    it('labels a foreign key with a name-like column', () => {
        expect(labelColumnOf([column('int', 'int'), {
            ...column('varchar', 'varchar(20)'),
            name: 'code',
        }, {
            ...column('varchar', 'varchar(80)'),
            name: 'Name',
        }], 'int')).toBe('Name')
        expect(labelColumnOf([column('int', 'int')], 'int')).toBeNull()
    })

    it('reads enum and set values from a MariaDB column type', () => {
        expect(listedOptions('enum(\'new\',\'it\'\'s done\')')).toEqual(['new', 'it\'s done'])
        expect(listedOptions('set(\'a\',\'b,c\')')).toEqual(['a', 'b,c'])
        expect(listedOptions('varchar(20)')).toBeUndefined()
    })
})
