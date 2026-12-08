# Migration safety rules

`strata migration-check` and the **Migration check** tab of a database read a migration statement by statement and
say what each one does to the table on the given server:

| Effect      | Meaning                                                                                                  |
|-------------|----------------------------------------------------------------------------------------------------------|
| Instant     | Only the table definition changes; the statement takes milliseconds whatever the table size.             |
| In place    | The server works in place without rebuilding the table (for example builds an index); writes go on.      |
| Rebuild     | The server rebuilds or copies the table while writes go on; it takes time, disk space and replica lag.   |
| Blocks writes | The server copies the table (`ALGORITHM=COPY`) or needs `LOCK=SHARED`; writes wait until it finishes. |

The effect depends on the server version, so Strata uses the version of the connected server, or the one given with
`--server mariadb:10.11` / `--server mysql:8.4`. The table of effects is checked against real servers: see
[Measured behaviour](#measured-behaviour). With a connected database Strata also reads the size of every table,
estimates how long a copy or rebuild takes and warns harder about big tables. Tables created earlier in the checked
files are known to be empty, and their columns are known even without a connection.

Findings have three levels. `error` and `warning` fail the command line check (`--fail-on error` lets warnings
through); `info` never does. To accept a finding after a review, put a comment in front of the statement:

```sql
-- strata:allow drop-column, rename
ALTER TABLE customers DROP COLUMN fax;
```

The finding then stays in the report as `info`.

The examples below run against a table `orders` with 20 million rows (6 GB) and a table `customers` with 200 000
rows (80 MB), on MariaDB 10.11 unless a section names another server. Every example is part of the test suite.

## Blocks writes (`blocking-copy`)

The statement copies the whole table, or rebuilds it with `LOCK=SHARED`. Reads go on, but every INSERT, UPDATE and
DELETE of the table waits until the statement finishes. Typical causes: changing the type of a column, a VARCHAR
growing over 255 bytes, reordering ENUM values, a stored generated column, a CHECK constraint, a foreign key with
`foreign_key_checks` on, a character set change, the first FULLTEXT index.

MariaDB 11.2 and newer copy the table online (`ALGORITHM=COPY, LOCK=NONE`): writes go on during the copy and are
applied at the end, so there the same changes are a long rebuild instead (see the next rule), except the first
FULLTEXT index and a new AUTO_INCREMENT column, which still block writes.

Error when the estimate is 10 s or more, warning from 1 s or when the size is unknown, info below that.

**Bad**

```sql
ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL;
```

**Good** – expand and contract: add a new column instantly, fill it in batches, switch the code, drop the old column
in a later release.

```sql
ALTER TABLE orders ADD COLUMN total_new DECIMAL(12,2) NULL, ALGORITHM=INSTANT;
```

When one ALTER mixes instant changes with a copy, Strata suggests splitting it, so the instant part does not wait
for the copy.

## Long rebuild (`table-rebuild`)

The table is rebuilt in place. Writes go on, but the rebuild takes a minute or more, needs free disk space about the
size of the table, and replicas apply the statement only when it finished on the primary, so they lag by the same
time. A short exclusive lock is taken at the start and the end, so a long transaction on the table delays it. On
MariaDB 11.2 and newer this includes the online table copy.

Warning when the estimate is a minute or more; info when the statement asks for `ALGORITHM` explicitly.

**Bad**

```sql
ALTER TABLE orders ENGINE=InnoDB;
```

**Good** – run it at a quiet time and make the server refuse instead of falling back to a copy.

```sql
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
```

## New NOT NULL column without a default (`not-null-without-default`)

The server fills existing rows with the implicit default of the type (`0`, `''`, a zero date), which is rarely
a real value, and every INSERT of the running application that does not name the new column fails in strict mode
until the new code is deployed.

**Bad**

```sql
ALTER TABLE orders ADD COLUMN source VARCHAR(20) NOT NULL;
```

**Good**

```sql
ALTER TABLE orders ADD COLUMN source VARCHAR(20) NOT NULL DEFAULT 'web', ALGORITHM=INSTANT;
```

## Column becomes NOT NULL (`not-null-existing-column`)

The ALTER fails when a row holds NULL (in non-strict mode the NULLs silently become the default of the type), and it
rebuilds the table. Fill the NULLs first, in batches; when the same migration does that, the finding is only info.

**Bad**

```sql
ALTER TABLE orders MODIFY note VARCHAR(50) NOT NULL;
```

**Good**

```sql
UPDATE orders SET note = '' WHERE note IS NULL LIMIT 10000;
ALTER TABLE orders MODIFY note VARCHAR(50) NOT NULL DEFAULT '', ALGORITHM=INPLACE, LOCK=NONE;
```

## Change can lose data (`lossy-type-change`)

The new type stores less than the old one: a shorter string, a smaller integer, a signed/unsigned switch, fewer
decimal places, an ENUM without some values, a narrower character set. Depending on the SQL mode the ALTER fails
halfway through a long copy or cuts the values silently.

**Bad**

```sql
ALTER TABLE customers MODIFY name VARCHAR(50) NOT NULL;
```

**Good** – check the data first, or make the column longer instead.

```sql
ALTER TABLE customers MODIFY name VARCHAR(150) NOT NULL, ALGORITHM=INSTANT;
```

## Drops a column (`drop-column`)

The data is gone for good, and every running instance of the old code that names the column fails until the new
code is deployed.

**Bad**

```sql
ALTER TABLE customers DROP COLUMN phone;
```

**Good** – deploy code that no longer uses the column, hide it (MariaDB 10.3+, MySQL 8.0.23+), keep a saved state,
and drop it in a later release with `-- strata:allow drop-column`.

```sql
ALTER TABLE customers MODIFY phone VARCHAR(20) NULL INVISIBLE, ALGORITHM=INSTANT;
```

## Drops an index queries may need (`drop-used-index`)

Strata looks the index up in the usage data of the server (`performance_schema` index statistics, MariaDB user
statistics) and in the queries it collected for the database. Error when the index is in use; info with a reminder
when there is no usage data.

**Bad**

```sql
ALTER TABLE orders DROP INDEX idx_created;
```

**Good** – hide the index first (MariaDB 10.6+ `IGNORED`, MySQL 8.0 `INVISIBLE`), watch the slow queries, then drop
it.

```sql
ALTER TABLE orders ALTER INDEX idx_created IGNORED;
```

## Adds a foreign key (`foreign-key`)

With `foreign_key_checks` on, MariaDB and MySQL add a foreign key only by copying the table, and the referenced table
is locked against changes for the whole time. With the checks off the key is added in place without a copy, but the
existing rows are not checked, so check for orphans yourself first.

**Bad**

```sql
ALTER TABLE orders ADD CONSTRAINT fk_customer FOREIGN KEY (customer_id) REFERENCES customers (id);
```

**Good**

```sql
SET foreign_key_checks = 0;
ALTER TABLE orders ADD CONSTRAINT fk_customer FOREIGN KEY (customer_id) REFERENCES customers (id),
    ALGORITHM=INPLACE, LOCK=NONE;
SET foreign_key_checks = 1;
```

## Renames what the application uses (`rename`)

Renaming a table or a column is instant, but the running application keeps using the old name until the new code is
deployed, and every query in between fails.

**Bad**

```sql
ALTER TABLE customers RENAME COLUMN phone TO phone_number;
```

**Good** – add the new name, deploy code that writes both, copy the data, and drop the old name later.

```sql
ALTER TABLE customers ADD COLUMN phone_number VARCHAR(20) NULL, ALGORITHM=INSTANT;
```

## Unique index can fail on duplicates (`unique-index`)

A unique index or primary key fails when the column already holds duplicates, and with `LOCK=NONE` also when
a duplicate is written while the index is being built. Strata prints a query that finds them. Info only, because
the statement then fails without changing anything.

**Bad**

```sql
ALTER TABLE customers ADD UNIQUE INDEX uq_email (email);
```

**Good** – run the duplicate query first, then add the index.

```sql
-- SELECT email, COUNT(*) FROM customers GROUP BY email HAVING COUNT(*) > 1 returned no row
ALTER TABLE customers ADD UNIQUE INDEX uq_email (email), ALGORITHM=NOCOPY, LOCK=NONE;
```

## Same table rebuilt more than once (`repeated-alter`)

Every ALTER that copies or rebuilds goes through the whole table again. One ALTER with several clauses does it once.

**Bad**

```sql
ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL;
ALTER TABLE orders MODIFY customer_id BIGINT UNSIGNED NOT NULL;
```

**Good**

```sql
ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL, MODIFY customer_id BIGINT UNSIGNED NOT NULL;
```

## Changes many rows in one transaction (`unbatched-dml`)

An UPDATE or DELETE of a big table (50 000 rows or more), or one without WHERE, runs as one transaction: it holds the
row locks to the end, grows the undo log, and replicas lag by its whole duration. A `LIMIT` or a key range
(`BETWEEN`) marks the statement as one batch.

**Bad**

```sql
UPDATE orders SET note = '' WHERE note IS NULL;
```

**Good**

```sql
UPDATE orders SET note = '' WHERE note IS NULL LIMIT 10000;
```

## Deletes a whole table (`drop-table`)

`DROP TABLE` and `TRUNCATE` delete the data for good, and the running application fails on every query of the table.

**Bad**

```sql
DROP TABLE customers;
```

**Good** – deploy code that no longer uses the table, save a Strata state, then confirm the drop.

```sql
-- strata:allow drop-table (unused since release 2.3, state saved)
DROP TABLE customers;
```

## Server refuses the requested ALGORITHM or LOCK (`refused-hint`)

The statement asks for `ALGORITHM=INSTANT`, `NOCOPY` or `INPLACE`, or `LOCK=NONE`, which the server cannot do for
this change, so the migration fails. That is the point of the hint, but it is better to find out before the
deployment.

**Bad**

```sql
ALTER TABLE orders MODIFY total DECIMAL(12,2) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE;
```

**Good**

```sql
ALTER TABLE orders ADD COLUMN total_new DECIMAL(12,2) NULL, ALGORITHM=INSTANT;
```

## No ALGORITHM to keep it cheap (`missing-hint`)

Without `ALGORITHM` the server silently falls back to a table copy when it cannot do the change the cheap way, for
example on another server version or row format than the one Strata checked. Info only.

Server: `mysql:8.4`

**Bad**

```sql
ALTER TABLE orders ADD INDEX idx_email (email);
```

**Good**

```sql
ALTER TABLE orders ADD INDEX idx_email (email), ALGORITHM=INPLACE, LOCK=NONE;
```

## Not understood (`unrecognized`)

Strata does not know the clause, or the current definition of the column is unknown (no connection and no CREATE
TABLE in the checked files), so it assumes the worst case: a table copy.

**Bad**

```sql
ALTER TABLE orders PARTITION BY HASH (id) PARTITIONS 4;
```

**Good** – check the statement on a copy of the table, then confirm it.

```sql
-- strata:allow unrecognized, blocking-copy (takes 40 s on a copy of production, run at night)
ALTER TABLE orders PARTITION BY HASH (id) PARTITIONS 4;
```

## Measured behaviour

The effects are not taken from the documentation alone. [`test/bench/ddl-probe.ts`](../test/bench/ddl-probe.ts) runs
every kind of change on a table with 400 000 rows and records, for each server:

- the cheapest `ALGORITHM` the server accepts (`INSTANT`, `NOCOPY`, `INPLACE`, `COPY`) and the weakest `LOCK`,
- whether the table was rebuilt (the InnoDB table id changes),
- how long the statement takes without hints, and whether an INSERT sent 50 ms after the start had to wait for it.

The results are in [`docs/ddl-probe`](ddl-probe), and the unit tests check Strata's table of effects against every
measured case. To measure another server version:

```sh
STRATA_PROBE_IMAGE=mariadb:11.8 STRATA_PROBE_NAME=mariadb-11.8 docker compose --profile probe run --rm probe
docker compose --profile probe rm -sf probe-db
```

Measured so far: MariaDB 10.6, 10.11 and 11.4, MySQL 8.0 and 8.4. What the measurements changed compared with
reading the manuals:

- MariaDB 11.2 and newer copy a table without blocking writes (`ALGORITHM=COPY, LOCK=NONE`); 10.6 and 10.11 block
  them for the whole copy.
- MySQL refuses any `LOCK` next to `ALGORITHM=INSTANT`, so the suggestions for MySQL never add one.
- MySQL 8 cannot drop an indexed column instantly; it rebuilds the table in place.
- MySQL changes a table comment in place without a rebuild, but not instantly.

Versions between the measured ones follow the version notes of MariaDB and MySQL. The time estimates divide the
table size by the speed measured there (copy about 70 MB/s, rebuild in place 120 MB/s, new index 330 MB/s) slowed
down 2.5 times for a disk instead of the memory the probe runs on, so take them as the order of magnitude.
