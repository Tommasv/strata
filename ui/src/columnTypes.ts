import type { EngineKind } from './api'

const postgresTypes = [
    'integer',
    'bigint',
    'smallint',
    'numeric(10,2)',
    'varchar(255)',
    'text',
    'boolean',
    'date',
    'timestamp',
    'timestamptz',
    'jsonb',
    'uuid',
    'text[]',
]

const mariadbTypes = [
    'int',
    'int unsigned',
    'bigint unsigned',
    'tinyint(1)',
    'varchar(255)',
    'char(2)',
    'text',
    'longtext',
    'decimal(10,2)',
    'date',
    'datetime',
    'timestamp',
    'json',
    'enum(\'a\',\'b\')',
]

const sqliteTypes = [
    'integer',
    'text',
    'real',
    'numeric',
    'blob',
    'varchar(255)',
    'boolean',
    'date',
    'datetime',
    'json',
]

export const columnTypes: Record<EngineKind, string[]> = {
    mariadb: mariadbTypes,
    postgres: postgresTypes,
    sqlite: sqliteTypes,
}
