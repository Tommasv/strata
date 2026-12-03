import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropDatabase, query, testApp } from './helpers.js'

const target = 'strata_it_migrations'
const context = testApp()

const log = async () => (await context.app.inject({
    method: 'GET',
    url: `/api/c/it/db/${target}/migrations`,
})).json().log

beforeAll(async () => {
    await createDatabase(target)
})

afterAll(async () => {
    await context.close()
    await dropDatabase(target)
})

describe('migrations', () => {
    it('reports no log when the database has no migration table', async () => {
        expect(await log()).toBeNull()
    })

    it('reads Doctrine migrations, newest first', async () => {
        await query(`CREATE TABLE \`${target}\`.doctrine_migration_versions (
            version VARCHAR(191) PRIMARY KEY, executed_at DATETIME NULL, execution_time INT NULL)`)
        await query(`INSERT INTO \`${target}\`.doctrine_migration_versions VALUES
            ('DoctrineMigrations\\\\Version20260101000000', '2026-01-01 10:00:00', 12),
            ('DoctrineMigrations\\\\Version20260201000000', '2026-02-01 10:00:00', 8)`)

        const result = await log()

        expect(result.tool).toBe('Doctrine Migrations')
        expect(result.migrations).toEqual([
            {
                name: 'DoctrineMigrations\\Version20260201000000',
                executedAt: '2026-02-01 10:00:00',
            },
            {
                name: 'DoctrineMigrations\\Version20260101000000',
                executedAt: '2026-01-01 10:00:00',
            },
        ])
        expect(result.limited).toBe(false)

        await query(`DROP TABLE \`${target}\`.doctrine_migration_versions`)
    })

    it('tells Nextras and Laravel migration tables apart by their columns', async () => {
        await query(`CREATE TABLE \`${target}\`.migrations (id INT AUTO_INCREMENT PRIMARY KEY,
            \`group\` VARCHAR(100), file VARCHAR(100), checksum CHAR(32), executed DATETIME, ready TINYINT)`)
        await query(`INSERT INTO \`${target}\`.migrations (\`group\`, file, checksum, executed, ready)
            VALUES ('structures', '2026-03-01-init.sql', '', '2026-03-01 09:00:00', 1)`)

        expect(await log()).toMatchObject({
            tool: 'Nextras Migrations',
            migrations: [
                {
                    name: 'structures/2026-03-01-init.sql',
                    executedAt: '2026-03-01 09:00:00',
                },
            ],
        })

        await query(`DROP TABLE \`${target}\`.migrations`)
        await query(`CREATE TABLE \`${target}\`.migrations (id INT AUTO_INCREMENT PRIMARY KEY,
            migration VARCHAR(191), batch INT)`)
        await query(`INSERT INTO \`${target}\`.migrations (migration, batch) VALUES ('2026_01_01_create_users', 1)`)

        expect(await log()).toMatchObject({
            tool: 'Laravel',
            migrations: [
                {
                    name: '2026_01_01_create_users',
                    executedAt: null,
                },
            ],
        })
    })
})
