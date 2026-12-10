# Changelog

## 0.12.0 – 2026-12-10

- Server → Users on MariaDB and PostgreSQL: the users with the databases they may read or change; create a user,
  change a password, set read, read & write, full or no access per database, or delete a user, always with the SQL
  shown first. Passwords are sent only as a hash (MariaDB native hash, PostgreSQL SCRAM-SHA-256 verifier).

## 0.11.0 – 2026-12-10

- Changed: importing an SQL file on MariaDB skips the dump's own `CREATE DATABASE` and `USE` statements, so a dump of
  one database always ends up in the database you import it into. Before, a dump made with `--databases` wrote back
  into the database it came from.
- Export: choose everything, the structure only or the rows only (`INSERT` statements for tables that already exist),
  for all tables or only some of them.
- Copy from another server: fill a database from a database of another connection in one step, with the current state
  saved first, personal data replaced before it is stored and the result saved as a state if you like. Nothing is
  stored in between.
- Copy a table into another database of the same MariaDB server, with or without its rows.
- Server → Processes: connections and the statements they run, refreshed every 3 seconds, with lock waits and the
  connection that holds the lock, transactions left open, and Stop query or Close connection.
- Find and replace: replace a text in every text column of every table of a database. The preview counts the rows
  per column and leaves values that look like serialized PHP alone; the change runs in one transaction, optionally
  with a state saved first.
- Query editor: tabs that can be named and are kept in the browser per database, a Format button, and the results of
  a `SELECT` from one table with a primary key can be edited in place.
- Structure: computed (generated) columns, virtual or stored, and CHECK constraints can be added, changed and dropped,
  as far as the database allows it (MariaDB cannot turn a virtual column into a stored one, PostgreSQL changes the
  expression from version 17, SQLite adds only virtual columns at the end and no CHECK constraints to an existing
  table). The structure shows the expression of a computed column and the CHECK constraints of a table.
## 0.10.5 – 2026-12-10

- Relations: clicking a number on a line opens a panel with every key it counts: the referencing table and columns,
  the referenced table and key columns, the ON DELETE and ON UPDATE rules (cascade and set null stand out) and the
  constraint name. Pointing at a key highlights its line, and table names open the table.
- Relations: a table's view shows the number of keys to each neighbouring table next to that table; clicking it opens
  the same panel.
- Relations: with all tables shown, typing in Find a table zooms to the matching tables and dims the rest.

## 0.10.4 – 2026-12-10

- Relations: the number of keys on a line between two groups stays readable at any zoom and is drawn above the
  groups. Pointing at it (tapping on a touch screen) highlights exactly those keys and the tables at both ends.
- Relations: a Grouped / Ungrouped switch for all tables of a large schema, remembered in the browser. Ungrouped shows
  every table in an alphabetical grid with faint lines that light up when you point at a table.

## 0.10.3 – 2026-12-10

- Objects: editing a view, function, procedure, trigger or MariaDB event replaces it in place with
  `CREATE OR REPLACE`, so on PostgreSQL a trigger function used by a trigger or a view other views select from can be
  changed. Changes PostgreSQL cannot make in place (fewer view columns, another return type) drop and create the
  object in the same transaction. A rename, another trigger table or MariaDB `IF NOT EXISTS` still drops and creates
  it; MariaDB puts the old definition back when the new one fails, and an edit never overwrites another object of
  the same name or arguments.
- Objects: the editor accepts exactly one `CREATE` statement on every database, with comments, a trailing semicolon,
  `$$` bodies, `BEGIN … END` and MariaDB `DELIMITER` blocks; PostgreSQL and SQLite no longer run a second statement
  after it.
- Objects on MariaDB with a user that may not see everything: the list no longer fails when a view or routine
  definition is hidden (the object is listed with the reason and can still be deleted), and a note says which kinds
  MariaDB hides without the TRIGGER, EVENT or routine privileges, including privileges granted through roles. A
  failed load shows an error instead of an endless skeleton, and a failed edit by a user without `SET USER` suggests
  removing the `DEFINER` clause.
- Trigger details keep the case of column names (`AFTER UPDATE OF status`).

## 0.10.2 – 2026-12-10

- The browser's `theme-color` follows the top bar: the environment colour (green local, orange staging, red
  production) in the light or dark shade, otherwise the neutral bar colour of the light or dark theme, updated when
  the connection or theme changes. Chrome on Android and older Safari no longer tint the window purple.

## 0.10.1 – 2026-12-10

- The whole top bar takes the colour of the environment (green local, orange staging, red production) and stays
  at the top while scrolling, so Safari tints the window in that colour. Without an environment it stays neutral.

## 0.10.0 – 2026-12-10

- Relations of large schemas (over 24 tables): tables are grouped by their foreign keys, each group named by its
  common prefix or main table, with the arrows inside a group, the number of keys between groups, a minimap and a
  list of groups to open one with its columns. The SVG and PNG download includes the groups.
- Try a migration on the database from the migration check: Strata saves a state first, runs the statements one by
  one with their real time and rows, shows the schema and row count changes, and undoes the migration with one click
  while the state is the newest one.

## 0.9.0 – 2026-12-10

- The number range in the column menu shows the smallest and largest value of the rows that match the other
  filters, from a new value range endpoint.

## 0.8.0 – 2026-12-10

- Changes to all rows matching the filters: after selecting the whole page, "Select all rows matching the filters"
  extends the selection beyond the page, and Set value or Delete then run one `UPDATE`/`DELETE … WHERE` built from
  the filters with bound values. The dialog shows the SQL, the number of rows and the tables a delete cascades to,
  asks to type the table name, and nothing changes if the number of matching rows differs from the preview.
  Read-only users and databases outside the writable list are refused as before.

## 0.7.0 – 2026-12-10

- Security: closed ways for read-only users to change data through the SQL read check. MariaDB executable comments
  (`/*! … */`, `/*M! … */`), `INTO OUTFILE`/`DUMPFILE`, `GET_LOCK`, `LOAD_FILE` and stored functions run by the
  advisor's `EXPLAIN` no longer pass as reads; PostgreSQL statements are sent one at a time, so a smuggled `COMMIT`
  is refused, and quoted, nested-comment and `U&"…"` calls of blocked functions are recognised (also `query_to_xml`,
  `ts_stat`, `pg_notify` and large objects); SQLite `VACUUM … INTO` is blocked across lines. MariaDB reads run in a
  read-only session, the advisor and the collector explain queries read-only, and writers limited to some databases
  can no longer reach another database through `CREATE OR REPLACE`, `CREATE INDEX … ON` or `CALL`.
- Saved views in the table view: filters, sorting and hidden columns saved under a name, private or shared with
  everyone who can open the connection (only the owner or an admin changes them), and a link that carries the whole
  state. Sorting is kept in the URL.

## 0.6.0 – 2026-12-09

- Friendlier filters in the table view: every filter is a chip above the table that opens for editing and has its own
  remove button, with undo. Filters come from a right-click on a cell (equals, excludes, more or less, same day,
  NULL, copy as a WHERE condition), from the column menu (right-click or the arrow in the header, with sorting and
  hiding), from an optional filter row under the header (`>=100`, `10..50`, `!=x`, `^prefix`, `null`) or from
  + Filter. The column menu fits the type: enum and boolean values with their counts, date presets and ranges,
  number ranges, and foreign keys searched by the name of the referenced row. WHERE shows the filters as SQL and
  opens them in the query editor. New filter operators `notIn` and `between`, and a value count endpoint.
- The compose file of the repository starts the published image, so the quick start no longer builds Strata from the
  source (`STRATA_VERSION=dev docker compose up --build` still does).
- The `strata` command says how to add a connection when Strata has none yet, instead of an empty list of
  connections.
- The README starts with screenshots, an animation and a comparison with other tools; the reference parts moved to
  `docs/`.

## 0.5.0 – 2026-12-08

- Safe copies of production data for MariaDB, also from MySQL 8 dumps: an anonymized import goes through a hidden
  working database, so personal data is replaced before the tables reach the target, and the result can be saved as a
  state. Columns are recognised by name, type and a sample of their values; new rules for tokens, Czech bank accounts,
  company IDs (IČO) and VAT IDs (DIČ); replacements are plausible Czech values, the same original gets the same
  replacement everywhere and unique columns stay unique. The suggestion can be edited and kept as
  `strata-anonymize.yaml` in the project. The report gives counts per column and table and lists suspicious columns
  that stayed, never a value.
- SQL imports accept MySQL 8 dumps: unknown `utf8mb4_0900_*` collations are mapped, and GTID and binary log
  statements, MySQL 8 only comments and `DEFINER` clauses are left out.

## 0.4.0 – 2026-12-08

- Migration check for MariaDB and MySQL: for every statement of a migration (pasted, opened as files or a folder)
  Strata says whether the server changes the table instantly, in place, by a rebuild or by a copy that blocks writes,
  based on the server version and the real size of the tables, with a time estimate. It also flags new NOT NULL
  columns without a default, lossy type changes, dropped columns and indexes that queries use, foreign keys, renames,
  unique indexes, repeated rebuilds and large unbatched UPDATEs, and suggests a safer form with ALGORITHM and LOCK or
  in steps. The behaviour was measured on MariaDB 10.6, 10.11 and 11.4 and MySQL 8.0 and 8.4; every rule is described
  with a bad and a good example in `docs/migration-rules.md`. `strata migration-check` does the same from a script,
  exits with 1 on a problem and prints JSON with `--json`; `--server mysql:8.4` checks without a connection.
- Collected queries for MariaDB on the Slow queries tab: turned on per database (off by default), Strata keeps the
  queries for 30 days with count, total, average and longest time and the indexes each shape uses, from
  performance_schema digests or the slow query log. Mark a change, or try an index from the advisor, to compare every
  query before and after it. Index health lists duplicate indexes and indexes no collected query used.
- The query list on the Slow queries tab fits a phone screen.

## 0.3.2 – 2026-12-07

- Security: a sign-in provider no longer connects itself by e-mail to an administrator or to a user with a passkey or
  an authenticator app, so a provider account with the same e-mail cannot skip their second step. They connect the
  provider from their account page.
- Security: thirty wrong passwords for one name block signing in for 15 minutes, also when they come from many
  addresses.
- Security: the page to open after a provider sign-in can no longer point to another site through a tab or a
  backslash in the address.
- Managing users, the second-step requirement and sign-in providers needs a sign-in from the last 15 minutes. Turning
  the requirement on signs out the users who have no second step. A read-only user can no longer stop watching live
  or slow queries. Sign-in limits and pending sign-ins keep a bounded number of entries in memory.

## 0.3.1 – 2026-12-07

- Security: a request whose path was percent-encoded (such as `/%61pi/...`) skipped the sign-in check and ran with
  administrator rights, so anyone who could reach Strata could read and change its databases and create an
  administrator. All earlier versions are affected; update and review the users in Settings.
- Security: in production Strata believed `X-Forwarded-For` from any client, so the limit on wrong passwords could be
  avoided by sending a different address each time. It now trusts the header only from a proxy on a loopback or
  private address.

## 0.3.0 – 2026-12-07

- Users in Settings: add users, choose their access per connection, make administrators and reset a lost second
  step without editing the connections file. A production Strata without users prints a one-time setup code to its
  log and asks for it to create the first administrator.
- Passkeys (Touch ID, Windows Hello, security keys, iCloud Keychain, password managers) for signing in without a
  password, and an authenticator app (TOTP) with recovery codes as a second step. An administrator can require one
  of them for everyone. The command line client asks for the code in a terminal or reads it from `STRATA_TOTP`.
- Single sign-on with any OpenID Connect provider (Google, Microsoft, GitLab, Keycloak, Authentik, Okta…) and with
  GitHub or GitHub Enterprise: users matched by verified e-mail, allowed domains, users created on first sign-in,
  accounts connected from the new account page.

- Query check around a migration: measure the favourite and recent SELECT queries of a database before it, measure
  them again after it and see which got slower, lost an index or fail, with the suggested index and a button back to
  the state saved before. `strata check <database> --baseline` and `strata check <database>` do the same from a
  script and exit with 1 when a query got worse.

## 0.2.0 – 2026-12-06

- Instant restore for MariaDB: Strata keeps a ready copy of each manual state up to `instantRestoreMiB` (2048 MiB by
  default, 0 turns it off) and moves it in with one `RENAME TABLE`. Restoring a 1 GB database took 0.06 s instead
  of 9.4 s; the next ready copy is prepared in the background. States with a ready copy are marked "instant restore".
- Compare two saved states with each other, not only a state with the current database: every table with rows
  before and after and the number of added, removed and changed rows, and the rows themselves.
- Data per git branch: `strata hook <database>` prints a `post-checkout` hook that keeps the data of the branch you
  leave and restores the data of the branch you check out (`strata switch`). The states page shows the branch.
- Benchmark measured on 1 GB of data instead of extrapolated from 262 MiB.
- Query advisor: a one-line cause on top and findings ordered by impact; trial indexes measured before and after
  (time and examined rows, median of read-only runs); four rules give the whole rewritten query and a check that it
  returns the same rows. MariaDB counts the rows read under a sort and in every loop of a join.

## 0.1.0 – 2026-12-06

First release.

### Databases and connections

- MariaDB 10.11+, PostgreSQL 15+ and SQLite connections, from a YAML file or added in Settings; a MySQL server is
  refused with a clear message.
- SSH tunnels with a pinned host key.
- Environments (local, staging, production) with a coloured top bar, badge and tab title.
- Users with per-connection read or write access, administrators and a production mode.

### Everyday work

- Browse, filter, sort and page tables, follow foreign keys and see which rows reference a row.
- Edit cells in place with conflict detection and undo, copy and bulk-edit selected rows, generate test rows.
- Hash a value with bcrypt or Argon2id (as PHP `password_hash` does), MD5, SHA-1 or SHA-256 when editing or inserting a row.
- Pick dates and times from a calendar in date, datetime, timestamp and time columns, in a cell or in the row form.
- Row form with a control for each column type: enum choices, set checkboxes, booleans, long text, foreign key suggestions from the referenced table, column comments, a generated UUID and Save as new row; enum and boolean cells edit with a choice list.
- Upload a file of up to 5 MB into a binary column, let the database fill in NOW(), CURRENT_DATE or CURRENT_TIME, and after saving close the form, insert another row or edit the next one.
- Query editor with completion, history, favourites and results as a table or a chart.
- Search a value in every table of a database.
- Pin databases to the top of the list, make your own groups, drag databases and groups above or below others for your own order or sort the list by name, size or last opened; the layout is kept per user and connection.
- Relation diagrams per database and per table, downloadable as SVG or PNG.
- Create, duplicate, rename, anonymize and delete databases, import and export dumps, CSV and JSON.
- Upload SQL dumps, CSV files and slow logs of any size in chunks that resume after a dropped connection; the import then runs on the server.
- Structure editing: tables, columns, indexes, foreign keys, views, triggers, routines and events.
- Server status and variables in groups, table maintenance.

### Database states

- Save a database before a risky change and restore it with one click, from the interface or the command line.
- Compare a database with another one or a saved state and get the migration.
- Applied migrations (Doctrine, Nextras, Phinx, Laravel) next to the states.

### Queries

- Rule-based advisor from `EXPLAIN` with index suggestions and trial indexes.
- Live queries with N+1 detection and slow queries from the server or a slow query log.
- Optional: ask Claude about a query with a description of its tables, relations and plan, without row contents.

### Running

- Docker image for amd64 and arm64 that runs as an unprivileged user, compose file with demo databases, and a
  standalone archive that needs only Node 24 and listens on 127.0.0.1 unless told otherwise.
- Works on desktop, tablet and phone.
