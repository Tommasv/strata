# Strata

A local database studio for MariaDB, PostgreSQL and SQLite with one-click database states and a rule-based
query advisor.

Strata is a web UI you run next to your development databases. Besides the everyday work (browse, filter, edit,
follow foreign keys, run queries, import and export) it adds two things other tools do not have:

- **Database states**: save the state of one database before a risky migration and get back to it with one click.
  Switch between saved states like between branches. It works per database on a server that other projects share,
  without stopping the server and without touching the other databases.
- **Query advisor**: paste a slow query and Strata explains *why* it is slow from `EXPLAIN` and the table statistics,
  and proposes a fix as a ready statement, for example
  ``ALTER TABLE `orders` ADD INDEX `idx_orders_status_created_at` (`status`, `created_at`);``.
  You can try the index, compare the plan, and remove it again. No AI and no data leave your machine.

Strata is meant for development databases. Locally it runs without a login; next to a deployed project it runs
with users and roles, see [Users and sign-in](#users-and-sign-in).

## Quick start

```bash
git clone https://github.com/Tommasv/strata.git
cd strata
docker compose up --build
```

Open <http://localhost:4590>. The compose file starts Strata, a demo MariaDB and a demo PostgreSQL, each with two
databases of made-up data (`shop` with foreign keys, a view and a trigger, in PostgreSQL also a second schema `audit`
and array, JSON and binary columns; `blog` without foreign keys), and a directory with a SQLite `shop` file. The demo
PostgreSQL has `pg_stat_statements`, so its live queries show exact counts.

Without the demo databases, run the published image (amd64 and arm64) and add your servers in Settings:

```bash
docker run -d --name strata -p 127.0.0.1:4590:80 -v strata-data:/app/data ghcr.io/tommasv/strata:0.4
```

To use your own server, add it in [Settings](#settings) (the gear in the top bar), or write a connections file (see
[connections.example.yaml](connections.example.yaml)) and point the compose file at it:

```bash
STRATA_CONNECTIONS_FILE=./my-connections.local.yaml docker compose up --build strata
```

## Features

| Area | What you get |
|---|---|
| Overview | Databases with size, rows and collation; tables with engine, rows, size and auto increment |
| New database | Create a database with a chosen collation and optionally import an SQL dump into it in one step |
| Database actions | Duplicate, rename (saved states move along), anonymized copy, delete with a saved state first |
| Deleting | Select tables to empty or delete (optionally without foreign key checks) and rows to delete in one transaction |
| Selected rows | Copy as tab-separated text, CSV, JSON or INSERT statements (⌘C copies the selection or the current cell), set one column to the same value in all of them in one transaction |
| Test data | Insert up to 10 000 made-up rows into a table: values follow column names and types (e-mails, names, phones, addresses, dates, enums, JSON), foreign keys point to existing rows and unique columns stay unique; a sample is shown before anything is inserted |
| Schema comparison | Compare with another database or a saved state and get the ALTER statements as a migration |
| Live queries | Watch what the application sends to the server for 10 minutes, grouped, with N+1 detection |
| Slow queries | Record slow queries for a while or open a slow query log, grouped by shape and sorted by total time, and check the worst ones with the advisor; for MariaDB also collect them in the background (off until you turn it on per database), compare before and after a change and find duplicate and unused indexes |
| Migration check | MariaDB and MySQL: say for each statement of a migration whether the server changes the table instantly, rebuilds it in place or copies it while writes wait, with the real table size, an estimate and a safer form; `strata migration-check` exits with 1 for CI |
| Structure editing | Create tables with columns and a primary key; add, change, drop and drag columns into place; indexes and foreign keys; rename, copy (with or without rows), empty or drop tables; optional state first |
| Views and routines | List views, triggers, procedures, functions and events with their definitions; create, edit and drop them from templates, with the old definition put back when a new one fails |
| Table operations | Change the storage engine, convert the collation, set the comment and the next AUTO_INCREMENT; CHECK, ANALYZE, OPTIMIZE and REPAIR (VACUUM and REINDEX in PostgreSQL and SQLite) |
| Server status | Key counters (connections, queries per second, cache hit rate, temporary tables on disk, slow queries), then status values and global variables sorted into groups (connections, InnoDB, logging, replication…). By default only non-zero counters and variables changed from the default show, with where each was set |
| Database list | Databases sharing a prefix (`shop_dev`, `shop_test`) are grouped on their own; pin databases to the top, make your own groups, drag databases and groups above or below others to set your own order (drop a database on the middle of a folder to put it in that group; everything also works from the ⋯ menu with Move up and Move down, also on a phone) or sort the list by name, size or last opened. The layout is kept per user and connection in `strata.sqlite` and follows databases renamed or deleted in Strata |
| Jump anywhere | ⌘K / Ctrl+K palette over databases, tables and pages |
| Smart cells | JSON viewer, long text expansion, preview of the referenced row on hover over a foreign key |
| Server overview | Version, uptime, sizes, last change per database, stale databases, states of deleted databases |
| Browsing | Fast paging by primary key, filters (=, ≠, contains, starts with, ranges, IN, NULL), sorting, exact count; hide, drag into order and resize columns per table, move between cells with the arrow keys |
| Editing | Edit cells in place (double-click, Enter, Tab, NULL, undo, a date and time picker) or rows in a form with a control for each type (enum and set choices, booleans, long text, foreign key suggestions, column comments), where a text value can be hashed with bcrypt, Argon2id, MD5, SHA-1 or SHA-256 or a UUID generated, a file of up to 5 MB uploaded into a binary column, NOW(), CURRENT_DATE or CURRENT_TIME left to the database, an edited row saved as a new one and the form kept open to insert another row or edit the next one; updates only apply when the value has not changed meanwhile |
| Foreign keys | Click a value to open the referenced row; see which rows reference the current one and how many |
| Relations | Diagram with column-to-column arrows for the database and per table (references and referenced by), plus relations inferred from `*_id` names (dashed); download the shown diagram as SVG (plain shapes and text) or PNG |
| Search | Find a value in every table of a database, with a row limit and a timeout per table |
| Query editor | SQL editor with completion, multiple statements, history with search and favourites, results as a table or a bar or line chart |
| Import and export | Database dump (gzip, zstd or plain), SQL import of any size (uploaded in chunks) with optional anonymization, CSV/JSON/SQL export of tables and results, CSV import |
| States | Named states per database, restore with confirmation, automatic save before every restore, compare a state with the current data or with another state (tables, added, removed and changed rows), data per git branch, clean-up |
| Migrations | Doctrine, Nextras, Phinx and Laravel migration logs next to the states, with the state saved before each migration and a way back to it |
| Query check | Measure the queries you use before a migration and again after it: which got slower, lost an index or fail, with an index suggestion and the way back to the state saved before; `strata check` exits with 1 for CI and scripts |
| Advisor | `EXPLAIN` and optional measured run, thirteen rules ordered by impact with a one-line cause, index suggestions as statements, trial indexes measured before and after, rewritten queries checked for the same rows |
| Settings | Add, test and change connections (with SSH tunnels), limits and the Claude key in the app; secrets are stored encrypted and changes apply without a restart |
| Any screen | Works on desktop, tablet and phone: the database list becomes a drawer and dialogs become bottom sheets |
| Ask AI | Optional: send a description of a query (its tables, relations, indexes, plan and the advisor findings, never row contents) to Claude and talk about how to make it faster, or copy the description as a prompt |

Everything above works for MariaDB and PostgreSQL. [PostgreSQL](#postgresql) describes where it works
differently. [SQLite](#sqlite) has everything except live queries and anonymized copies.

### Database states

A saved state is a copy of one database kept on the same server in a hidden database named `__strata_<id>`:

1. Strata reads the definitions of tables, views, triggers, procedures, functions and events.
2. It creates the tables in the state database and copies the rows with `INSERT … SELECT` while the source tables
   are locked for writing (`LOCK TABLES … READ`), so the copy is consistent. Reads keep working.
3. Restoring first moves the current tables into a new automatic state with one atomic `RENAME TABLE` (instant,
   nothing is copied), then copies the saved tables back and recreates views, triggers, routines and events.
4. The restored state stays untouched, so you can return to it again; the automatic state lets you undo the restore.

**Instant restore (MariaDB).** After you save a state, Strata prepares a second, ready copy of it in the background
(`__strata_ready_<id>`). Restoring then moves that copy in with one `RENAME TABLE` instead of copying rows, so it takes
under a second whatever the size of the database (0.06 s for 1 GB), and the next ready copy is prepared in the
background again. Until it is ready, a restore copies the rows as described above. Ready copies are kept for manual states up to 2048 MiB
(`instantRestoreMiB`, 0 turns them off) and double the disk space those states take. Measured numbers are in
[docs/benchmark.md](docs/benchmark.md).

**Comparing states.** Compare a state with the current database or with another saved state, for example "before"
and "after" a deployment. Strata lists every table with its rows before and after and the number of added, removed
and changed rows, and shows the rows themselves per table. Nothing is copied: both sides are read where they are.

Every step is written to a journal. If a restore fails, Strata rolls back to exactly the previous state; if Strata
stops in the middle, the next start offers to roll the unfinished operation back.

Each state takes as much space as the database itself, twice as much with a ready copy. Strata shows the sizes, suggests removing automatic states
beyond the newest five (configurable) and never deletes anything without a confirmation.

Known limits: sequences are not supported yet; system-versioned tables keep only their current rows; tables in other
databases that reference the restored one by foreign key are not touched.

PostgreSQL states work differently, see [PostgreSQL](#postgresql).

#### Migrations

The States page also lists the migrations recorded in the database (`doctrine_migration_versions` or
`migration_versions` of Doctrine Migrations, `migrations` of Nextras Migrations or Laravel, `phinxlog` of Phinx),
newest first, and for each one the newest state saved before it ran, with a button to go back to it. Times without a
time zone are read as the local time of the browser; Laravel does not record when a migration ran.

#### Query check

A migration that drops an index or changes a column can make queries slow or break them without any error at deploy
time. The query check catches that before the application does:

1. Before the migration, **Measure before migration** on the States page measures up to 30 SELECT queries of the
   database: favourites first, then the query history (queries with `?` or `$1` placeholders, failed and writing ones
   are skipped). Each runs in a read-only transaction, up to three times within two seconds, and Strata keeps the
   median time, the rows examined and the plan.
2. After the migration, **Check after migration** measures the same queries again and lists the ones that got
   slower (1.5× and at least 5 ms more by default; times under 1 ms count as 1 ms), the ones where a table lost its
   index and is now read in full, and the ones that fail now. For a slower query it shows the index the advisor
   suggests; open the query in the editor to measure that index on a copy before you add it.
3. If the migration was a mistake, **Back to before** restores the newest state saved before the measurement.

Slow query logs and `pg_stat_statements` are not used as a source: they keep queries with their values replaced by
placeholders, which cannot be run again as they are. Give your own queries with `--queries` instead.

From the command line, in a deploy script or CI:

```bash
docker exec strata strata save shop "Before migration"
docker exec strata strata check shop --baseline
./migrate
docker exec strata strata check shop
```

`check --baseline` measures the favourites and history, or the SELECT queries in a file separated by `;`
(`--queries queries.sql` with a path inside the container, or
`docker exec -i strata strata check shop --baseline --queries - < queries.sql`). `check` prints the queries that got worse with the index
to try and exits with 1 when there is one, together with the `strata restore` command that goes back.
`--threshold 2` and `--min-ms 20` change what counts as slower.

#### From the command line

The image contains a `strata` command that talks to the running Strata, so a migration script can save a state first:

```bash
docker exec strata strata save shop "Before migration"
docker exec strata strata states shop
docker exec strata strata restore shop "Before migration" --confirm shop
docker exec strata strata databases
```

`--connection <id>` picks a connection (default: the first one). `save` waits until the state is complete and exits
with a non-zero code when saving fails, so `strata save shop && ./migrate` only migrates with a saved state. Restoring
needs the database name in `--confirm`.

#### Migration check

The Migration check tab (MariaDB connections) and `strata migration-check` read a migration and say what each
statement does to its table on the connected server: nothing, an instant change, a change in place while writes go
on, a rebuild, or a copy that blocks writes. It uses the server version and the real size of the tables, estimates
the time and also flags new NOT NULL columns without a default, lossy type changes, dropped columns and indexes that
queries use, foreign keys, renames and large unbatched UPDATEs. Every rule is described with a bad and a good example
in [docs/migration-rules.md](docs/migration-rules.md); the behaviour was measured on MariaDB 10.6, 10.11 and 11.4
and MySQL 8.0 and 8.4.

```bash
docker exec -i strata strata migration-check shop - < migrations/2024-05-01.sql
docker exec strata strata migration-check --server mysql:8.4 /app/data/migrations --json
```

Give files, folders (read recursively, in the order of their names) or `-` for standard input. It exits with 1 when
it finds an error or a warning (`--fail-on error` only for errors); `--json` prints the whole report. `--server`
checks without a connection for a given server (`mariadb:10.11`, `mysql:8.0`; without a patch number the
latest release of that version), without table sizes. Mark a statement you have thought through with `-- strata:allow drop-column` to keep it out of the count.

#### Collected queries

On the Slow queries tab of a MariaDB database, Collected keeps the queries of that database for 30 days in 5-minute
steps: count, total, average and longest time, rows read and the indexes each shape uses. Collecting is off until you
turn it on for the database. Strata reads `performance_schema` statement digests when the server has them; otherwise
it turns on the slow query log of the server (`log_output` TABLE) with the threshold you choose, reads it every
minute and switches the settings back when the last database stops collecting. On a test server with 60 000 short
queries a second, collecting queries slower than 10 ms cost under 1 % of throughput and collecting every query about
9 % ([measurement](docs/query-collect-overhead.json), `test/bench/collect-overhead.ts`).

Mark a change (trying an index from the advisor marks it on its own) to compare each query shape before and after.
Index health lists indexes that repeat another one or that no collected query used, with the statement to drop them.
The migration check uses the collected queries to warn before dropping an index they need.

#### Data per git branch

A branch with other migrations needs other tables. Strata can keep the data of each git branch and swap it in when you
check the branch out. Install a git hook in your project once:

```bash
docker exec strata strata hook shop > .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout
```

After that, every `git checkout` or `git switch` of a branch runs
`strata switch shop <branch> --from <previous branch> --confirm shop`:

- The data of the branch you leave is kept as a state of kind *branch*, named after the branch.
- If the branch you check out has such a state, it is restored. With a ready copy (MariaDB) that takes well under a
  second.
- A new branch keeps the data it starts from.

There is one state per branch: the next switch replaces it. Checking out a single file, a detached HEAD or a rebase
leaves the data as it is. The states page shows the branch the database is on. Branch states only work on connections
with the `local` environment.

`strata hook` takes more databases (`strata hook shop shop_test`), `--connection <id>` and `--container <name>` if the
container is not called `strata`. Delete the states of deleted branches on the states page.

### Anonymized copies

A safe copy of a production database for development: personal data is replaced with plausible made-up values before
the data is stored where you work.

- Sources: an SQL dump of MariaDB or MySQL (also a MySQL 8 `mysqldump`, see below), imported into a new or existing
  database, or another database on the same MariaDB server ("Anonymized copy…" in the database menu).
- A dump is imported into a hidden working database (`__strata_anon_…`) first. Triggers are dropped there, the values
  are replaced, and only then the tables move to the target database and the triggers, views and routines are created
  again. When anything fails, the working database is dropped; working databases older than a day are removed on the
  next import. The original values do exist in the working database for the time of the import (and in the binary log
  of the server, if it keeps one).
- Columns are recognised by name and type, and by a sample of up to 200 values per text column read only in memory:
  e-mails, phones, first, last and full names, street, city, postcode, IP, birth date, password hashes, tokens and
  secrets, IBAN, Czech bank account numbers, company IDs (IČO with a valid check digit) and VAT IDs (DIČ). Text columns
  whose name suggests free text (`note`, `comment`, `payload`, …) or whose sample contains e-mails or phone numbers are
  reported as suspicious.
- Replacements are Czech names, streets and cities, `+420` phones, valid IČO and DIČ, bank accounts and IBANs;
  e-mails always end with `@example.test`, tokens keep their length, password hashes become the hash of `password`,
  NULL and empty values stay empty. The same original value gets the same replacement in every table and column with
  that rule (e-mails ignoring case, phones ignoring the format and a `+420`/`00420` prefix). Columns with a unique or
  primary key are replaced through a mapping table that guarantees different values.
- The suggestion can be changed in the dialog and downloaded as `strata-anonymize.yaml` to keep in the project
  repository. The file decides first; columns it does not name are recognised as usual:

  ```yaml
  tables:
    customers:
      email: email
      note: clear
      city: keep   # checked, not personal
  ```

  Rules: `email`, `phone`, `firstName`, `lastName`, `fullName`, `street`, `city`, `zip`, `ip`, `birthDate`,
  `password`, `token`, `iban`, `bankAccount`, `companyId`, `vatId`, `clear` and `keep`.
- The result can be saved as a state right away. The report lists every replaced column with the number of values and
  the rows per table, the suspicious columns that stayed as they are and the columns of the rules file that do not
  exist. It contains counts only, never a value, and so does the operation log.

MySQL 8 dumps: `utf8mb4_0900_*` collations become `utf8mb4_unicode_520_ci` (`utf8mb4_bin` for binary ones) when the
server does not know them, and `SET @@GLOBAL.GTID_PURGED`, `SET @@SESSION.SQL_LOG_BIN`, MySQL 8 only `/*!80xxx */`
comments and `DEFINER` clauses are left out (this applies to every SQL import). An anonymized import also leaves out
`CREATE DATABASE` and `USE`, so the dump cannot write outside the working database. A live connection to a MySQL server
is not supported.

Files for an SQL or CSV import and slow query logs go to the server in 16 MB chunks, so their size is limited only by
the free disk space of the server (it is checked before the upload starts). A chunk that fails is sent again and the
upload continues where it stopped; the file waits in `uploads/` of the data directory and is deleted once it has been
read, or after 24 hours. The SQL import then runs on the server on its own, so a long import does not depend on the
browser keeping one request open.

### Live queries

Watching turns on the server's general query log (`log_output` gets `TABLE`) for 10 minutes and restores the previous
settings afterwards, also when Strata stops. Queries are grouped by their shape with literals removed; a shape that ran
10 or more times within one second is flagged as a likely N+1 problem. The connection must be `readWrite` and the user
needs the privilege to change global variables.

### Slow queries

The Slow queries tab groups slow statements by their shape and sorts them by the total time they took, with count,
average, maximum and rows read. "Check with the advisor" explains the slowest example of the top shapes and shows the
findings next to each shape; opening a shape shows the full advisor report.

- MariaDB: recording turns on the slow query log with your threshold (`log_output` gets `TABLE`) for 5–30
  minutes and restores the previous settings afterwards, also when Strata stops. Only connections opened after the
  start use the new threshold. The connection must be `readWrite`. If the slow log already writes to a table, it is
  shown without recording.
- PostgreSQL: reads `pg_stat_statements`; measuring remembers the current numbers and shows only what runs from then
  on, nothing is changed on the server. Statements with `$n` parameters have to be filled in before the advisor can
  explain them.
- Log file: a MariaDB slow query log or a PostgreSQL log written with `log_min_duration_statement`, also as
  `.gz` or `.zst`. The file is read on the fly and not stored.

### Query advisor rules

| Rule | Finds |
|---|---|
| `full-table-scan`, `full-index-scan` | A large table read completely although the query filters it |
| `join-without-index` | Joins solved with a join buffer instead of index lookups |
| `filesort`, `temporary-table` | Sorting or grouping without a usable index |
| `function-on-column` | `DATE(col) = …`, `LOWER(col) = …` and similar, with a range rewrite where possible |
| `leading-wildcard` | `LIKE '%…'` |
| `implicit-conversion`, `join-type-mismatch` | Strings compared with numbers, joins between different types or collations |
| `or-across-columns` | `OR` over different columns |
| `select-star` | `SELECT *` with large columns or joins |
| `large-offset` | `OFFSET` of 1000 and more, with a keyset pagination hint |
| `dependent-subquery`, `not-in-subquery` | Correlated subqueries and `NOT IN (SELECT …)` |
| `examined-vs-returned` | Measured runs that read far more rows than they return |
| `redundant-index` | Indexes that are a prefix of another index |
| `foreign-key-without-index` | PostgreSQL foreign keys whose columns no index starts with, when the query joins or filters on them or deletes and updates the referenced table |

Index suggestions put equality columns first (ordered by known cardinality), then one range column or the sort
columns, skip indexes that already exist and estimate the size. "Advise + measure" runs a `SELECT` inside a read-only
transaction to report the real time and examined rows (in PostgreSQL with `EXPLAIN ANALYZE`).

The report opens with one sentence on the main cause, for example "Examines 1,800,000 rows to return 20: no index on
orders (status, total)", and lists the findings by severity and then by the rows they read.

"Try this index" creates the suggested index, measures the query before and after (median of up to three read-only
runs within two seconds) and shows for example "1.84 s → 12 ms, examined 1,800,000 → 20 rows"; "Remove index" drops it
again. SQLite reports the time only.

Four rules come with the whole query rewritten: `NOT IN (SELECT …)` to `NOT EXISTS`, `OR` across columns to `UNION`, a
correlated aggregate subquery to a grouped `LEFT JOIN`, and a function around a column to a range. Where a rewrite
could change more than intended (a subquery on the same table, `UNION` with `ORDER BY` or `LIMIT`), none is offered.
Note that `NOT EXISTS` differs from `NOT IN` on purpose when the subquery returns `NULL`. "Check that it returns the
same rows" runs both queries read-only (a single `SELECT` each, up to 100,000 rows) and compares the rows
as a multiset, and their order when the query has `ORDER BY`. When the results differ, Strata shows the first row that
only one of them returns and hides the copy button.

## PostgreSQL

A connection with `engine: postgres` shows a database as database → schema → table. Tables in `public` keep their
plain name, tables of other schemas are shown as `schema.table`, and the table list can be filtered by schema.

All features work for PostgreSQL too: browsing, editing rows, structure editing, foreign key navigation and
relations, the query editor, search, import and export, creating databases with a chosen collation, emptying and
deleting tables, saved states with schema and row comparison, duplicating, renaming and anonymizing databases, schema
comparison with a migration, live queries and the advisor.

How it works:

- Read-only batches run inside `BEGIN TRANSACTION READ ONLY` with `SET LOCAL statement_timeout`; after a write batch
  Strata runs `DISCARD ALL` so no session settings stay behind. The editor refuses `GRANT`, `REVOKE`, `COPY`,
  `ALTER SYSTEM`, role and tablespace statements, `SET ROLE`, `SET SESSION AUTHORIZATION` and server functions such as
  `pg_terminate_backend`, `pg_read_file` or `set_config`.
- Cells come back exactly as PostgreSQL prints them (`{sale,demo}` for arrays, `{"a": 1}` for `jsonb`, timestamps
  without time zone conversion), so an edited value goes back unchanged.
- SQL import runs `psql` with `--single-transaction` and `ON_ERROR_STOP`: a failing file changes nothing. Strata
  checks the stream first and refuses psql meta-commands (`\!`, `\connect`, `\copy`, …) and `COPY` that reads files
  or runs programs; `COPY … FROM stdin` data and the `\restrict` lines of current `pg_dump` versions are accepted.
- A saved state is a copy made with `CREATE DATABASE __strata_<id> TEMPLATE <database> STRATEGY FILE_COPY`; its name,
  note and table list are kept as JSON in the comment of that database. Restoring renames the current database to a
  new automatic state with `ALTER DATABASE … RENAME` (instant) and creates the database again from the saved copy,
  with its owner, comment and database settings. Duplicating uses the same template copy.
- PostgreSQL copies, renames and drops a database only when nobody else is connected to it. Strata closes its own
  connections first; when another application is connected, the operation stops and names it (application name,
  user, host and process id) so you can close it and try again. Nothing is terminated.
- The advisor reads `EXPLAIN (FORMAT JSON)`, shows every plan node and suggests indexes as
  `CREATE INDEX "idx_…" ON "schema"."table" (…);`.
- Structure changes run as one transaction, so a change of several column properties applies completely or not at
  all. Columns cannot be moved (PostgreSQL has no column order change), an identity replaces auto increment and there
  is no FULLTEXT index (add a GIN index in the query editor). Renaming a table to `other_schema.name` moves it to that
  schema.
- A new database is created from `template0` with the chosen ICU, libc or builtin locale.
- Instead of ignoring foreign key checks, emptying and deleting offer `CASCADE`; the dialog lists the tables that are
  emptied too, or the foreign keys and views that are removed with the table, before you confirm.
- Schema comparison reads the catalog of both databases and writes the migration as one transaction (`BEGIN` …
  `COMMIT`) with schemas, sequences, tables, columns, constraints, indexes and foreign keys. Views, functions,
  triggers and comments are not compared.
- PostgreSQL cannot read two databases in one query, so the row comparison of a state reads a hash of every row from
  both databases and compares them in Strata; it works for tables with a primary key and up to 1,000,000 rows.
- An anonymized copy is a template copy whose personal columns are then replaced in one transaction; when a rule
  fails, the copy is removed again.
- Live queries read `pg_stat_activity` four times a second and change nothing on the server. A query is seen while it
  runs or while it is the last one of its connection, so very short queries between two reads are missed and the
  counts are too low. When the `pg_stat_statements` extension is installed in the connection's database
  (`shared_preload_libraries = 'pg_stat_statements'` and `CREATE EXTENSION pg_stat_statements`), the groups and counts
  come from it and are exact, and a query run 10 times within a second is flagged as an N+1 suspect. Catalog queries
  are left out.

## SQLite

A SQLite connection is a directory: every `*.sqlite`, `*.sqlite3`, `*.db` and `*.db3` file in it is one database,
named after the file without the extension. Mount the directory into the container and point `path` at it:

```yaml
connections:
    - id: files
      label: Project files
      engine: sqlite
      path: /data/sqlite
      mode: readWrite
      writable: [app, 'test_*']
```

```yaml
services:
    strata:
        volumes:
            - ./var/db:/data/sqlite
```

- A new database is a new `<name>.sqlite` file in the directory; deleting a database deletes its file with the `-wal`
  and `-shm` files.
- A state is a copy of the file made with the SQLite backup API, so it is consistent even while an application writes
  to the database. States live in `STRATA_DATA_DIR/sqlite-states/<connection>`, not next to your files. Restoring
  saves the current file as an automatic state first and then replaces the file; an application that keeps the file
  open sees the restored data after it reopens it.
- Reads use a read-only connection, so a query that tries to write fails instead of changing data. There is no query
  timeout. `ATTACH`, `DETACH`, `VACUUM INTO`, extensions and `writable_schema` are refused.
- SQLite cannot change a column or a foreign key in place. Strata then rebuilds the table the way the SQLite
  documentation describes (new table, copy of the rows, drop, rename, indexes and triggers again) in one transaction
  and checks the foreign keys before it commits; if any row would break a foreign key, nothing changes. Tables with
  `CHECK` constraints, generated columns or `WITHOUT ROWID` are changed in the query editor instead.
- Row counts are exact (`count(*)`), sizes come from the `dbstat` table. Foreign keys are enforced on every write
  (`PRAGMA foreign_keys = ON`).
- A dump is a plain SQL script like `sqlite3 .dump` writes; an SQL import runs in one transaction with foreign keys
  checked off until the end.
- The advisor reads `EXPLAIN QUERY PLAN`: `SCAN` is a full scan, `SEARCH` an index lookup and `USE TEMP B-TREE` a sort
  or grouping without an index. Index suggestions are `CREATE INDEX` statements.

## Running without Docker

`docker build --target standalone --output type=local,dest=release .` writes `release/strata-<version>.tar.gz`. It
holds the server bundled into one file, the UI and prebuilt SQLite bindings for Linux (glibc and musl), macOS and
Windows on x64 and arm64, so it needs only Node 24 and no `node_modules`:

```bash
tar -xzf strata-0.4.0.tar.gz
STRATA_CONNECTIONS=./connections.yaml STRATA_DATA_DIR=./data STRATA_PORT=4590 node strata-0.4.0/server/main.mjs
```

Without Docker it listens on `127.0.0.1` only; set `STRATA_LISTEN_HOST=0.0.0.0` to reach it from other machines, and
then only with users (see [Users and sign-in](#users-and-sign-in)). `strata-0.4.0/strata` is the command line
client. Dumps and SQL imports call `mariadb-dump`, `mariadb`, `pg_dump` and
`psql`, so install the clients you need on that machine; everything else works without them. With Node and the
dependencies installed, `npm run build:standalone` builds the same archive into `dist/standalone`.

## Settings

The gear in the top bar opens Settings, where you add, test, change and remove connections, set the limits below and
the Claude API key, turn Claude on per connection, and manage users and sign-in providers (see
[Users and sign-in](#users-and-sign-in)). Changes apply right away, without a restart.

- Settings live in `strata.sqlite` in the data directory. Passwords, SSH keys, passphrases, client secrets,
  authenticator keys and the API key are encrypted with `secret.key`, which Strata creates there on first use
  (readable only by its owner). Keep the two together in backups; without `secret.key` the stored secrets cannot be read and the affected connections say so.
- Secrets are write-only: the page shows whether one is set, never the value. Leave a password field empty to keep
  the saved one.
- Test connection tries the form before you save it. For an SSH tunnel without a host key it shows the fingerprint the
  server presented and lets you trust it.
- The connections file always wins: a limit, the `ai` section or a connection set there is shown locked, and the
  connections file is optional when everything is set in the app.
- With users, only those with `admin: true` see Settings. Without users everyone can change them, as everyone can
  reach every connection.

## Configuration

Strata reads an optional YAML file (`STRATA_CONNECTIONS`, default `/app/data/connections.local.yaml`). Everything
except `environment`, `allowedHosts` and `sessionHours` can also be set in Settings:

```yaml
allowedHosts: [studio.example.localhost]
queryTimeoutSeconds: 30
resultRowLimit: 1000
keepAutoSnapshots: 5
fullScanThreshold: 1000
instantRestoreMiB: 2048

connections:
    - id: local
      label: Local MariaDB
      host: mariadb
      port: 3306
      user: strata
      passwordFile: /app/data/mariadb.password
      mode: readWrite
      writable: [shop, 'test_*']
    - id: pg
      label: Local PostgreSQL
      engine: postgres
      host: postgres
      port: 5432
      user: strata
      database: postgres
      passwordFile: /app/data/postgres.password
      mode: readWrite
      writable: [shop, 'test_*']
```

- `engine` is `mariadb` (default), `postgres` (also `postgresql`) or `sqlite`. The port defaults to 3306 or 5432 and
  the user to `root` or `postgres`. A SQLite connection has `path` (the directory with the files) instead of host,
  port, user and password.
- Supported servers are MariaDB 10.11 or newer (tested with 10.11, 11.4 and 11.8) and PostgreSQL 15 or newer (tested
  with 15, 16, 17 and 18). MySQL is not supported yet: Strata relies on MariaDB features (statement timeouts,
  `ANALYZE FORMAT=JSON`, `mariadb-dump`) and says so when a connection points at a MySQL server.
- `database` (PostgreSQL only, default `postgres`) is the maintenance database Strata connects to for the database
  list, creating, renaming and copying databases.

- `password`, `passwordEnv` or `passwordFile` provide the password. It is never sent to the browser or logged.
- `ssh` opens an SSH tunnel for a server that is reachable only through SSH, as databases on most hostings are:

  ```yaml
      ssh:
          host: ssh.example.com
          port: 22
          user: app
          privateKeyFile: /app/data/id_ed25519
          passphraseEnv: STRATA_SSH_PASSPHRASE
          hostKey: 'SHA256:GlhxZefcosC0BuNY9HEDYDsS4s5CWL1HIqh6eczEgy0'
  ```

  `host` and `port` of the connection are then the database as seen from the SSH server. Strata checks the server's
  key against `hostKey`; without it the connection shows the fingerprint the server presented, so you can compare it
  with `ssh-keygen -lf` on the server and add it. Dumps and imports go through the same tunnel, and the top bar shows
  `· SSH` next to the address.
- `mode` is `readOnly` by default. With `readWrite`, writes, imports and states are still allowed only in databases
  that match `writable` (glob patterns). System databases and state databases are always read-only.
- `environment` is `local` (default), `staging` or `production` and tells at a glance where you are when you
  switch between connections: the top bar gets a green, amber or red line and a matching badge, staging and
  production prefix the tab title, and the connection list shows the same badge.
- `allowedHosts` adds host names (besides `localhost`, `127.0.0.1`, `[::1]` and `*.localhost`) under which the UI may
  be opened.

| Environment variable | Default | Meaning |
|---|---|---|
| `STRATA_ENVIRONMENT` | `local` | `local` or `production`; overrides `environment` from the connections file |
| `STRATA_CONNECTIONS` | `/app/data/connections.local.yaml` | Connections file |
| `STRATA_DATA_DIR` | `/app/data` | Query history, operation journal, settings, database list layouts and `secret.key`, SQLite states |
| `STRATA_PORT` | `80` | HTTP port inside the container |
| `STRATA_LISTEN_HOST` | `0.0.0.0` in the image, `127.0.0.1` without Docker | Address Strata listens on |
| `STRATA_HOST_PORT` (compose) | `4590` | Port published on `127.0.0.1` by `compose.yaml` |

The container starts as root only to hand the data directory (a volume or a bind mount) to the `node` user (uid 1000)
and then runs Strata as that user. With `user:` set to another uid it skips that step, so the data directory must
already be writable by it. Where a platform does not let a non-root user listen on port 80, set `STRATA_PORT`, for
example to `8080`.

A dedicated database user keeps Strata away from everything else:

```sql
CREATE USER 'strata'@'%' IDENTIFIED BY '…';
GRANT SELECT, SHOW VIEW, PROCESS, EVENT, TRIGGER ON *.* TO 'strata'@'%';
GRANT ALL PRIVILEGES ON `shop`.* TO 'strata'@'%';
GRANT ALL PRIVILEGES ON `\_\_strata\_%`.* TO 'strata'@'%';
```

In PostgreSQL the user needs `CREATEDB` for new databases and states, must own the databases it saves, restores,
renames or deletes, and sees which other applications are connected and what they run (live queries) with
`pg_read_all_stats`:

```sql
CREATE ROLE strata LOGIN CREATEDB PASSWORD '…';
GRANT pg_read_all_stats TO strata;
ALTER DATABASE shop OWNER TO strata;
```

## Asking Claude about a query

Ask AI in the query editor prepares a plain description of the query for Claude: the query, the server settings
that matter, `CREATE TABLE` of every table it uses and of the tables one foreign key away, row counts, sizes, index
cardinality, relations (declared and inferred from `*_id` names), the execution plan, an optional measured run and
the advisor findings. Row contents are never part of it, and literal values in the query and the plan are replaced
with `?` unless you tick "Include literal values". The description is shown before anything is sent.

Copy as prompt works without any setting. Sending to Claude needs an API key and Claude turned on for each
connection that may use it, either in Settings or in the connections file:

```yaml
ai:
    apiKeyEnv: ANTHROPIC_API_KEY
    model: claude-opus-5-5
    effort: high

connections:
    - id: local
      host: mariadb
      ai: true
```

- `apiKeyEnv` or `apiKeyFile` provides the Claude API key. It is never sent to the browser or logged.
- `model` defaults to `claude-opus-5-5` and `effort` (`low`, `medium`, `high`, `xhigh`, `max`) to `high`.
- With current Claude models (Opus 5.5, Fable, Sonnet 5.5) requests use the API's server-side fallbacks, so an
  overloaded model is answered by the next one in line; the answer shows which model replied.
- `baseUrl` points to another endpoint with the same API, such as a proxy.

Connections without `ai: true` only offer Copy as prompt, so client databases stay off by default.

## Users and sign-in

Without users Strata has no login and every connection is open, which is right on your own machine. Add the first
administrator in **Settings → Users** and Strata asks everyone to sign in from then on.

In Settings an administrator adds users with a password and/or an e-mail, chooses `read` or `write` per connection
(or for all of them), makes them administrators, resets a lost second step and deletes them. Each user manages their
own sign-in methods on the **Account** page (the name in the top bar):

- **Passkeys** – Touch ID, Face ID, Windows Hello, a security key or a password manager such as iCloud Keychain or
  1Password. A passkey replaces both the password and the second step. Passkeys need a host name, so open Strata at
  `localhost` or its domain, not at an IP address.
- **Authenticator app** – a 6-digit code (TOTP, RFC 6238) asked for after the password, with ten single-use recovery
  codes. A code is accepted once.
- **Connected sign-ins** – link a sign-in provider (below) to the account.
- Password change and *Sign out other devices*.

**Require a passkey or an authenticator app** in Settings makes every user without one set it up right after the
password; until then they can only reach their account page, and turning it on signs out everyone who has neither.
Sign-ins through a provider count as their own second step. Changing sign-in methods, and managing users and sign-in
providers in Settings, needs a sign-in from the last 15 minutes.

### Sign-in providers (SSO)

Strata signs people in with any OpenID Connect provider (Google, Microsoft Entra ID, GitLab, Keycloak, Authentik,
Okta, Auth0, Zitadel, Dex…) and with GitHub or GitHub Enterprise. Add one in **Settings → Sign-in providers**: the
dialog has presets and shows the callback URL to register at the provider:

```
https://db.example.com/api/sso/<id>/callback
```

| Provider | Issuer URL | Where to create the client |
| --- | --- | --- |
| Google | `https://accounts.google.com` | Google Cloud console → Credentials → OAuth client ID (Web application) |
| Microsoft | `https://login.microsoftonline.com/<tenant-id>/v2.0` | Entra ID → App registrations (Web) |
| GitLab | `https://gitlab.com` or your GitLab URL | Preferences → Applications, scopes `openid email profile` |
| Keycloak | `https://keycloak.example.com/realms/<realm>` | Clients → Create client, client authentication on |
| GitHub | empty, or the GitHub Enterprise URL | Settings → Developer settings → OAuth Apps |

- A provider signs in a user whose **verified** e-mail matches the user's e-mail in Strata, and remembers the
  account for the next time. Administrators and users with a passkey or an authenticator app are not connected by
  e-mail; they connect a provider from their account page, as any user can.
- `allowedDomains` limits the provider to e-mails from those domains. With `createUsers` Strata creates a user on the
  first sign-in from an allowed domain, with the access in `newUserAccess`; it is refused without `allowedDomains`.
- The flow uses PKCE, `state` and `nonce`; the ID token is checked against the provider's keys. The client secret is
  stored encrypted in the data directory and never shown again.

### In the connections file

Users and providers can also live in the connections file. They show in Settings as locked; their passkeys,
authenticator app and connected accounts are still kept in the data directory.

```yaml
environment: production
allowedHosts: [db.example.com]
sessionHours: 12
requireSecondFactor: true

users:
    - name: tom
      passwordHash: 'scrypt$16384$8$1$…'
      email: tom@example.com
      admin: true
      access: {'*': write}
    - name: support
      email: support@example.com
      access: {app: read}

sso:
    - id: company
      label: Company login
      issuer: https://login.example.com/realms/main
      clientId: strata
      clientSecretEnv: STRATA_SSO_SECRET
      allowedDomains: [example.com]
      createUsers: true
      newUserAccess: {'*': read}
    - id: github
      type: github
      clientId: Iv1.0123456789
      clientSecretFile: /run/secrets/github
```

- `strata hash-password` reads a password (hidden when typed, or from a pipe) and prints the hash for `passwordHash`.
  Passwords themselves never go into the file. A user without `passwordHash` signs in through a provider or a
  passkey.
- `access` maps a connection id, or `*` for all of them, to `read` or `write`. A user sees only the connections in
  the map. `read` makes the connection read-only for that user; `write` still follows the connection's `mode` and
  `writable` list.
- `admin: true` lets the user open Settings and change connections, users, limits and the Claude key.
- `clientSecretEnv` names an environment variable and `clientSecretFile` a file with the client secret; the secret
  itself never goes into the file.

### Production

- `environment: production` needs the public host name in `allowedHosts`. Strata then trusts the `X-Forwarded-*`
  headers from a proxy in front of it on a loopback or private address (the usual Docker network), marks the session
  cookie `Secure`, and shows a red production marker in the top bar and on the sign-in page so it cannot be mistaken
  for a local one.
- A production Strata without users does not open: it prints a one-time setup code to its log
  (`docker compose logs strata`) and the sign-in page asks for that code to create the first administrator.
- Sessions live in `strata.sqlite` in the data directory, expire after `sessionHours` without activity and after 7
  days at the latest. Five wrong passwords or codes for one name from one address, twenty from one address, or
  thirty for one name from anywhere block signing in for 15 minutes.
- The command line client signs in with `STRATA_USER` and `STRATA_PASSWORD`. A user with an authenticator app
  also sets `STRATA_TOTP` to the current code (or a recovery code), or types it when asked in a terminal; passkeys
  work only in a browser.

Strata can run next to each project as one more service of its stack, with a single connection to the project's
database by its service name:

```yaml
services:
    strata:
        image: ghcr.io/tommasv/strata:0.4
        environment:
            STRATA_CONNECTIONS: /etc/strata/connections.yaml
        volumes:
            - ./strata.local.yaml:/etc/strata/connections.yaml:ro
            - strata-data:/app/data

volumes:
    strata-data:
```

Terminate HTTPS in the proxy in front of it and keep the connections file out of the repository.

## Security

- The compose file publishes the port on `127.0.0.1` only. Expose Strata to a network only with users and
  `environment: production` behind HTTPS; turn on the required second step for anything reachable from the internet.
- Requests with an unknown `Host` or a foreign `Origin` are rejected (protection against DNS rebinding and CSRF), and
  every non-GET request needs the `X-Strata: 1` header.
- Every write shows its target: the connection colour and the database name are always visible, row edits show the
  SQL first, and writes from the editor need a confirmation. `UPDATE`/`DELETE` without `WHERE`, `DROP`, `TRUNCATE`,
  imports and restores require typing the database name.
- The editor refuses statements that change the server (`GRANT`, `SET GLOBAL`, `CREATE USER`, `KILL`, `ALTER SYSTEM`,
  …) and `USE`; writes to databases outside the `writable` list are refused even when written as `other_db.table`.
- Read-only batches run inside a read-only transaction with a statement timeout.
- Strata makes no outgoing connections other than to the configured databases, to the sign-in providers you add,
  and to the Claude API only when the `ai` section is set and you send a question from a connection with `ai: true`.

## Development

Everything runs in Docker:

```bash
docker compose --profile dev run --rm dev                   # lint, typecheck, unit tests, build
docker compose --profile test run --rm test                 # integration tests against MariaDB 10.11 and PostgreSQL 17
docker compose --profile test down                          # stop the test databases
```

The integration tests create their own databases with made-up data in a throw-away MariaDB and PostgreSQL (`tmpfs`),
and cover browsing, editing, the editor guards, search, import/export, saving, restoring, switching, failure rollback,
crash recovery, the advisor rules, duplicating, renaming, anonymizing, schema and row comparison, live queries,
structure changes and safe imports; for PostgreSQL also schemas, collations, `CASCADE`, migrations that make two
schemas equal, live queries with and without `pg_stat_statements`, refused psql commands and states blocked by other
connections.

Stack: TypeScript, Node 24, Fastify, mysql2, pg, node-sql-parser, better-sqlite3; Vue 3, Vite, CodeMirror 6, Vue Flow.
The image contains the `mariadb`, `pg_dump` and `psql` clients for dumps and imports.

### Database engines

Every connection gets an engine object (`src/drivers/engine.ts`) with introspection, browsing, mutations, query
execution, import and export, the advisor and a state driver, plus a list of features the UI uses to hide what the
engine cannot do. MariaDB lives in `src/drivers/mariadb`, PostgreSQL in `src/drivers/postgres` and SQLite in
`src/drivers/sqlite`.

## License

MIT
