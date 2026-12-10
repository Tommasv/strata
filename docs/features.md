# Features

Everything Strata does, with the details of each feature. Back to the [README](../README.md).

| Area | What you get |
|---|---|
| Overview | Databases with size, rows and collation; tables with engine, rows, size and auto increment |
| New database | Create a database with a chosen collation and optionally import an SQL dump into it in one step |
| Database actions | Duplicate, rename (saved states move along), anonymized copy, delete with a saved state first |
| Deleting | Select tables to empty or delete (optionally without foreign key checks) and rows to delete in one transaction |
| Selected rows | Copy as tab-separated text, CSV, JSON or INSERT statements (⌘C copies the selection or the current cell), set one column to the same value in all of them in one transaction; select all rows matching the filters to set a value in or delete every one of them with one statement, after typing the table name |
| Test data | Insert up to 10 000 made-up rows into a table: values follow column names and types (e-mails, names, phones, addresses, dates, enums, JSON), foreign keys point to existing rows and unique columns stay unique; a sample is shown before anything is inserted |
| Schema comparison | Compare with another database or a saved state and get the ALTER statements as a migration |
| Live queries | Watch what the application sends to the server for 10 minutes, grouped, with N+1 detection |
| Slow queries | Record slow queries for a while or open a slow query log, grouped by shape and sorted by total time, and check the worst ones with the advisor; for MariaDB also collect them in the background (off until you turn it on per database), compare before and after a change and find duplicate and unused indexes |
| Migration check | MariaDB and MySQL: say for each statement of a migration whether the server changes the table instantly, rebuilds it in place or copies it while writes wait, with the real table size, an estimate and a safer form; try it on the database with a state saved first, see the real time of each statement and what changed, and undo it with one click; `strata migration-check` exits with 1 for CI |
| Structure editing | Create tables with columns and a primary key; add, change, drop and drag columns into place; computed (generated) columns, virtual or stored; CHECK constraints; indexes and foreign keys; rename, copy (with or without rows, on MariaDB also into another database), empty or drop tables; optional state first |
| Views and routines | List views, triggers, procedures, functions and events with their definitions; create, edit and drop them from templates, with the old definition put back when a new one fails |
| Table operations | Change the storage engine, convert the collation, set the comment and the next AUTO_INCREMENT; CHECK, ANALYZE, OPTIMIZE and REPAIR (VACUUM and REINDEX in PostgreSQL and SQLite) |
| Processes | Connections and the statements they run, refreshed every 3 seconds: who waits for a lock and who holds it, transactions left open, and Stop query or Close connection for each |
| Users | Database users with the databases they may use (read, read & write, full, owner on PostgreSQL); create a user, change a password, set the rights per database or delete a user, always with the SQL shown first. Passwords are sent to the server only as a hash, and Strata's own user cannot be changed |
| Server status | Key counters (connections, queries per second, cache hit rate, temporary tables on disk, slow queries), then status values and global variables sorted into groups (connections, InnoDB, logging, replication…). By default only non-zero counters and variables changed from the default show, with where each was set |
| Database list | Databases sharing a prefix (`shop_dev`, `shop_test`) are grouped on their own; pin databases to the top, make your own groups, drag databases and groups above or below others to set your own order (drop a database on the middle of a folder to put it in that group; everything also works from the ⋯ menu with Move up and Move down, also on a phone) or sort the list by name, size or last opened. The layout is kept per user and connection in `strata.sqlite` and follows databases renamed or deleted in Strata |
| Jump anywhere | ⌘K / Ctrl+K palette over databases, tables and pages |
| Smart cells | JSON viewer, long text expansion, preview of the referenced row on hover over a foreign key |
| Server overview | Version, uptime, sizes, last change per database, stale databases, states of deleted databases |
| Browsing | Fast paging by primary key, filters as chips from a right-click on a cell or column, a filter row or the column menu with value counts, number ranges with their min and max, date presets and foreign key search (=, ≠, contains, starts with, ranges, IN, NOT IN, NULL), WHERE handed to the query editor, sorting, exact count; hide, drag into order and resize columns per table, move between cells with the arrow keys; saved views of filters, sorting and hidden columns, private or shared, with a link that opens the same view |
| Editing | Edit cells in place (double-click, Enter, Tab, NULL, undo, a date and time picker) or rows in a form with a control for each type (enum and set choices, booleans, long text, foreign key suggestions, column comments), where a text value can be hashed with bcrypt, Argon2id, MD5, SHA-1 or SHA-256 or a UUID generated, a file of up to 5 MB uploaded into a binary column, NOW(), CURRENT_DATE or CURRENT_TIME left to the database, an edited row saved as a new one and the form kept open to insert another row or edit the next one; updates only apply when the value has not changed meanwhile |
| Foreign keys | Click a value to open the referenced row; see which rows reference the current one and how many |
| Relations | Diagram with column-to-column arrows for the database and per table (references and referenced by), plus relations inferred from `*_id` names (dashed); large schemas are shown as groups of related tables with the number of keys between groups, a minimap and each group on its own, or ungrouped as an alphabetical grid, and Find a table zooms to the matches; a table's view shows the number of keys to each neighbour, and clicking any number lists those keys with their columns and ON DELETE / ON UPDATE rules; download the shown diagram as SVG (plain shapes and text) or PNG |
| Search | Find a value in every table of a database, with a row limit and a timeout per table |
| Find and replace | Replace a text in every text column of every table: a preview counts the rows per column, values that look like serialized PHP are left alone, everything changes in one transaction with an optional state first |
| Query editor | SQL editor with tabs (named, kept in the browser per database), completion, formatting, multiple statements, history with search and favourites, results as a table or a bar or line chart; results of a `SELECT` from one table with a primary key can be edited in place |
| Import and export | Database dump (gzip, zstd or plain) of everything, the structure only or the rows only, of all tables or chosen ones; SQL import of any size (uploaded in chunks) with optional anonymization; copy a database from another connection straight into this one, with a state saved first and personal data replaced on the way if you like; CSV/JSON/SQL export of tables and results, CSV import |
| States | Named states per database, restore with confirmation, automatic save before every restore, compare a state with the current data or with another state (tables, added, removed and changed rows), data per git branch, clean-up |
| Migrations | Doctrine, Nextras, Phinx and Laravel migration logs next to the states, with the state saved before each migration and a way back to it |
| Query check | Measure the queries you use before a migration and again after it: which got slower, lost an index or fail, with an index suggestion and the way back to the state saved before; `strata check` exits with 1 for CI and scripts |
| Advisor | `EXPLAIN` and optional measured run, thirteen rules ordered by impact with a one-line cause, index suggestions as statements, trial indexes measured before and after, rewritten queries checked for the same rows |
| Settings | Add, test and change connections (with SSH tunnels), limits and the Claude key in the app; secrets are stored encrypted and changes apply without a restart |
| Any screen | Works on desktop, tablet and phone: the database list becomes a drawer and dialogs become bottom sheets |
| Ask AI | Optional: send a description of a query (its tables, relations, indexes, plan and the advisor findings, never row contents) to Claude and talk about how to make it faster, or copy the description as a prompt |

Everything above works for MariaDB and PostgreSQL. [PostgreSQL](databases.md#postgresql) describes where it works
differently. [SQLite](databases.md#sqlite) has everything except live queries, anonymized copies, processes, users and
CHECK constraints on an existing table.

## Database states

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
[docs/benchmark.md](benchmark.md).

**Comparing states.** Compare a state with the current database or with another saved state, for example "before"
and "after" a deployment. Strata lists every table with its rows before and after and the number of added, removed
and changed rows, and shows the rows themselves per table. Nothing is copied: both sides are read where they are.

Every step is written to a journal. If a restore fails, Strata rolls back to exactly the previous state; if Strata
stops in the middle, the next start offers to roll the unfinished operation back.

Each state takes as much space as the database itself, twice as much with a ready copy. Strata shows the sizes, suggests removing automatic states
beyond the newest five (configurable) and never deletes anything without a confirmation.

Known limits: sequences are not supported yet; system-versioned tables keep only their current rows; tables in other
databases that reference the restored one by foreign key are not touched.

PostgreSQL states work differently, see [PostgreSQL](databases.md#postgresql).

### Migrations

The States page also lists the migrations recorded in the database (`doctrine_migration_versions` or
`migration_versions` of Doctrine Migrations, `migrations` of Nextras Migrations or Laravel, `phinxlog` of Phinx),
newest first, and for each one the newest state saved before it ran, with a button to go back to it. Times without a
time zone are read as the local time of the browser; Laravel does not record when a migration ran.

### Query check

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

### From the command line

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

The examples use a container named `strata`, as `docker run --name strata` creates it. With the compose file of this
repository, run the same commands as `docker compose exec strata strata …`, and give `strata hook` the container name
that `docker compose ps` shows (`--container strata-strata-1`).

### Migration check

The Migration check tab (MariaDB connections) and `strata migration-check` read a migration and say what each
statement does to its table on the connected server: nothing, an instant change, a change in place while writes go
on, a rebuild, or a copy that blocks writes. It uses the server version and the real size of the tables, estimates
the time and also flags new NOT NULL columns without a default, lossy type changes, dropped columns and indexes that
queries use, foreign keys, renames and large unbatched UPDATEs. Every rule is described with a bad and a good example
in [docs/migration-rules.md](migration-rules.md); the behaviour was measured on MariaDB 10.6, 10.11 and 11.4
and MySQL 8.0 and 8.4.

```bash
docker exec -i strata strata migration-check shop - < migrations/2024-05-01.sql
docker exec strata strata migration-check --server mysql:8.4 /app/data/migrations --json
```

Give files, folders (read recursively, in the order of their names) or `-` for standard input. It exits with 1 when
it finds an error or a warning (`--fail-on error` only for errors); `--json` prints the whole report. `--server`
checks without a connection for a given server (`mariadb:10.11`, `mysql:8.0`; without a patch number the
latest release of that version), without table sizes. Mark a statement you have thought through with `-- strata:allow drop-column` to keep it out of the count.

**Try on the database** saves a state of the database, runs the migration statement by statement and shows the time
each took on this server, the rows it changed, the tables whose structure changed and the tables with a different
number of rows. It stops at the first statement that fails. **Undo migration** restores the saved state with a click
while it is the newest state of the database; after another state was saved it asks for the database name like any
restore. The restore saves the migrated tables first, so both versions stay on the States page.

### Collected queries

On the Slow queries tab of a MariaDB database, Collected keeps the queries of that database for 30 days in 5-minute
steps: count, total, average and longest time, rows read and the indexes each shape uses. Collecting is off until you
turn it on for the database. Strata reads `performance_schema` statement digests when the server has them; otherwise
it turns on the slow query log of the server (`log_output` TABLE) with the threshold you choose, reads it every
minute and switches the settings back when the last database stops collecting. On a test server with 60 000 short
queries a second, collecting queries slower than 10 ms cost under 1 % of throughput and collecting every query about
9 % ([measurement](query-collect-overhead.json), `test/bench/collect-overhead.ts`).

Mark a change (trying an index from the advisor marks it on its own) to compare each query shape before and after.
Index health lists indexes that repeat another one or that no collected query used, with the statement to drop them.
The migration check uses the collected queries to warn before dropping an index they need.

### Data per git branch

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

## Anonymized copies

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

## Live queries

Watching turns on the server's general query log (`log_output` gets `TABLE`) for 10 minutes and restores the previous
settings afterwards, also when Strata stops. Queries are grouped by their shape with literals removed; a shape that ran
10 or more times within one second is flagged as a likely N+1 problem. The connection must be `readWrite` and the user
needs the privilege to change global variables.

## Slow queries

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

## Processes

Server → Processes lists the connections and what they run, refreshed every 3 seconds while the tab is visible. Idle
connections and Strata's own are hidden until you switch them on, except a connection that holds a transaction open
or blocks another one.

- A connection that waits for a lock is shown on top with what it waits for and who holds it. PostgreSQL names the
  holder (`pg_blocking_pids`); MariaDB names it for row locks (`information_schema.INNODB_LOCK_WAITS`) and for
  metadata locks only with the `METADATA_LOCK_INFO` plugin; without it Strata lists the connections that were already
  open when the wait began and says it is a guess.
- Stop query cancels the running statement and keeps the connection (`KILL QUERY`, `pg_cancel_backend`); Close ends
  the connection and rolls back its transaction (`KILL CONNECTION`, `pg_terminate_backend`). Both need a `readWrite`
  connection and are never offered for Strata's own connections.

## Users

Server → Users lists the accounts of a MariaDB or PostgreSQL server with the databases each may use. Rights are
summed up as read (`SELECT`), read & write (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) or full (everything on the
database); anything else is shown as custom, and Show grants shows the exact `GRANT` lines.

- Every change shows the statements first and runs them only after you confirm; deleting a user also asks for its
  name. The connection must be `readWrite`, and Strata refuses to change the user it connects as.
- Passwords never reach the server in plain text: MariaDB gets the native password hash
  (`IDENTIFIED BY PASSWORD '*…'`), PostgreSQL a SCRAM-SHA-256 verifier made in Strata. The preview shows dots instead.
  The new password is shown once after the change and is not stored.
- On MariaDB a user is `name@host`; host `%` connects from anywhere. Setting the rights replaces the database-level
  grants of that user on that database (`REVOKE ALL PRIVILEGES ON db.*` first).
- On PostgreSQL a user is a role that can log in. Rights apply to every schema of the database, the tables and
  sequences in it and the default privileges for tables created later. Deleting a role first hands the objects it
  owns in each database to Strata's user (`REASSIGN OWNED`, `DROP OWNED`), so no table disappears with it.

## Query advisor rules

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
