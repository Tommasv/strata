export type ProbeCase = {
    id: string
    alter: string
    setup?: string[]
    session?: string[]
}

export const template = `CREATE TABLE tpl (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    a INT NOT NULL,
    b VARCHAR(50) NOT NULL,
    c VARCHAR(100) NULL,
    d TEXT NULL,
    e DECIMAL(10,2) NOT NULL DEFAULT 0,
    f ENUM('x','y') NOT NULL DEFAULT 'x',
    g INT UNSIGNED NULL,
    h VARCHAR(20) NULL,
    created DATETIME NOT NULL,
    PRIMARY KEY (id),
    KEY idx_a (a),
    KEY idx_b (b)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const foreignKey = 'ADD CONSTRAINT fk_g FOREIGN KEY (g) REFERENCES parent (id)'

export const probeCases: ProbeCase[] = [
    {
        id: 'add-column-nullable',
        alter: 'ADD COLUMN x INT NULL',
    },
    {
        id: 'add-column-default',
        alter: 'ADD COLUMN x INT NOT NULL DEFAULT 0',
    },
    {
        id: 'add-column-not-null-no-default',
        alter: 'ADD COLUMN x INT NOT NULL',
    },
    {
        id: 'add-column-after',
        alter: 'ADD COLUMN x INT NULL AFTER a',
    },
    {
        id: 'add-column-first',
        alter: 'ADD COLUMN x INT NULL FIRST',
    },
    {
        id: 'add-column-auto-increment',
        alter: 'DROP PRIMARY KEY, ADD COLUMN x INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST',
        setup: ['ALTER TABLE t MODIFY id INT UNSIGNED NOT NULL'],
    },
    {
        id: 'add-column-stored',
        alter: 'ADD COLUMN x INT AS (a + 1) STORED',
    },
    {
        id: 'add-column-virtual',
        alter: 'ADD COLUMN x INT AS (a + 1) VIRTUAL',
    },
    {
        id: 'drop-column',
        alter: 'DROP COLUMN h',
    },
    {
        id: 'drop-column-indexed',
        alter: 'DROP COLUMN b',
    },
    {
        id: 'rename-column',
        alter: 'RENAME COLUMN h TO h2',
    },
    {
        id: 'change-rename-column',
        alter: 'CHANGE COLUMN h h2 VARCHAR(20) NULL',
    },
    {
        id: 'varchar-extend-same-bytes',
        alter: 'MODIFY c VARCHAR(150) NULL',
    },
    {
        id: 'varchar-extend-cross-bytes',
        alter: 'MODIFY b VARCHAR(100) NOT NULL',
    },
    {
        id: 'varchar-shrink',
        alter: 'MODIFY c VARCHAR(60) NULL',
    },
    {
        id: 'int-to-bigint',
        alter: 'MODIFY a BIGINT NOT NULL',
    },
    {
        id: 'int-signedness',
        alter: 'MODIFY g INT NULL',
    },
    {
        id: 'decimal-widen',
        alter: 'MODIFY e DECIMAL(12,2) NOT NULL DEFAULT 0',
    },
    {
        id: 'enum-append',
        alter: 'MODIFY f ENUM(\'x\',\'y\',\'z\') NOT NULL DEFAULT \'x\'',
    },
    {
        id: 'enum-insert',
        alter: 'MODIFY f ENUM(\'x\',\'z\',\'y\') NOT NULL DEFAULT \'x\'',
    },
    {
        id: 'make-nullable',
        alter: 'MODIFY a INT NULL',
    },
    {
        id: 'make-nullable-unindexed',
        alter: 'MODIFY e DECIMAL(10,2) NULL DEFAULT 0',
    },
    {
        id: 'make-not-null',
        alter: 'MODIFY c VARCHAR(100) NOT NULL',
    },
    {
        id: 'set-default',
        alter: 'ALTER COLUMN e SET DEFAULT 1',
    },
    {
        id: 'drop-default',
        alter: 'ALTER COLUMN e DROP DEFAULT',
    },
    {
        id: 'column-comment',
        alter: 'MODIFY c VARCHAR(100) NULL COMMENT \'city\'',
    },
    {
        id: 'reorder-column',
        alter: 'MODIFY h VARCHAR(20) NULL AFTER id',
    },
    {
        id: 'column-charset',
        alter: 'MODIFY h VARCHAR(20) CHARACTER SET latin1 NULL',
    },
    {
        id: 'convert-charset',
        alter: 'CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
    },
    {
        id: 'add-index',
        alter: 'ADD INDEX idx_c (c)',
    },
    {
        id: 'add-unique',
        alter: 'ADD UNIQUE INDEX uq_h (h)',
    },
    {
        id: 'add-fulltext',
        alter: 'ADD FULLTEXT INDEX ft_d (d)',
    },
    {
        id: 'drop-index',
        alter: 'DROP INDEX idx_b',
    },
    {
        id: 'rename-index',
        alter: 'RENAME INDEX idx_b TO idx_b2',
    },
    {
        id: 'change-primary-key',
        alter: 'DROP PRIMARY KEY, ADD PRIMARY KEY (id, a)',
    },
    {
        id: 'add-foreign-key',
        alter: foreignKey,
    },
    {
        id: 'add-foreign-key-unchecked',
        alter: foreignKey,
        session: ['SET SESSION foreign_key_checks = 0'],
    },
    {
        id: 'drop-foreign-key',
        alter: 'DROP FOREIGN KEY fk_g',
        setup: [`ALTER TABLE t ${foreignKey}`],
    },
    {
        id: 'add-check',
        alter: 'ADD CONSTRAINT chk_a CHECK (a >= 0)',
    },
    {
        id: 'table-comment',
        alter: 'COMMENT = \'probe\'',
    },
    {
        id: 'auto-increment',
        alter: 'AUTO_INCREMENT = 1000000',
    },
    {
        id: 'force-rebuild',
        alter: 'FORCE',
    },
    {
        id: 'row-format',
        alter: 'ROW_FORMAT = COMPACT',
    },
    {
        id: 'rename-table',
        alter: 'RENAME TO t_renamed',
    },
]
