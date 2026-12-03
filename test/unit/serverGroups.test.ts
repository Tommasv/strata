import { describe, expect, it } from 'vitest'
import { groupStatus, groupVariables, variableSource } from '../../src/drivers/mariadb/serverGroups.js'

const named = (...names: string[]) => names.map((name) => ({
    name,
}))

describe('MariaDB server groups', () => {
    it('groups variables by purpose in a fixed order', () => {
        expect(groupVariables(named('port', 'innodb_buffer_pool_size', 'zz_unknown', 'max_connections', 'log_error',
            'sql_mode', 'have_ssl', 'have_compress', 'version')).map((item) => [item.name, item.group])).toEqual([
            ['version', 'Server'],
            ['max_connections', 'Connections and threads'],
            ['port', 'Connections and threads'],
            ['innodb_buffer_pool_size', 'InnoDB'],
            ['log_error', 'Logging'],
            ['have_ssl', 'Security'],
            ['have_compress', 'Storage engines'],
            ['sql_mode', 'SQL behaviour'],
            ['zz_unknown', 'Other'],
        ])
    })

    it('matches exact names only where asked to', () => {
        expect(groupVariables(named('port', 'ports_extra')).map((item) => item.group))
            .toEqual(['Connections and threads', 'Other'])
    })

    it('groups status counters case-insensitively', () => {
        expect(groupStatus(named('Com_select', 'Uptime', 'Innodb_rows_read', 'Threads_connected', 'Bytes_sent'))
            .map((item) => item.group)).toEqual([
            'Server',
            'Queries and commands',
            'Connections and threads',
            'Traffic',
            'InnoDB',
        ])
    })

    it('tells set variables from defaults', () => {
        expect(variableSource('CONFIG')).toEqual({
            source: 'config file',
            changed: true,
        })
        expect(variableSource('COMPILE-TIME').changed).toBe(false)
        expect(variableSource('AUTO')).toEqual({
            source: 'automatic',
            changed: false,
        })
        expect(variableSource(null)).toEqual({
            source: null,
            changed: null,
        })
    })
})
