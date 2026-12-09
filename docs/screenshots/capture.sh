#!/bin/sh
# Makes the README screenshots and animations in docs/images from the published image and made-up data.
# Usage: docs/screenshots/capture.sh   (STRATA_IMAGE=… to use another image)
set -eu
cd "$(dirname "$0")"

compose() {
    docker compose "$@"
}

strata() {
    compose exec -T strata strata "$@"
}

sql() {
    compose exec -T shop-db mariadb shop -e "$1"
}

compose down -v --remove-orphans >/dev/null 2>&1 || true
compose up -d --wait strata
sql 'ANALYZE TABLE customers, products, orders, order_items, invoices' >/dev/null

strata save shop 'Seed data' --note 'Fresh import of the demo store'
strata switch shop feature/invoice-reminders --from main --confirm shop
sql "ALTER TABLE invoices ADD COLUMN reminder_sent_at DATETIME NULL;
    INSERT INTO doctrine_migration_versions VALUES
        ('DoctrineMigrations\\\\Version20241118103000', NOW(), 1840);"
strata save shop 'Before reminder backfill' --note 'Migration 20241118103000 ran'
sql "UPDATE invoices SET reminder_sent_at = due_at + INTERVAL 3 DAY WHERE paid_at IS NULL;
    DELETE FROM orders WHERE status = 'cancelled' AND id % 3 = 0;"

compose run --rm capture
compose down -v
