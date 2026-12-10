# PostgreSQL and SQLite

Where Strata works differently for PostgreSQL and SQLite than for MariaDB. Back to the [README](../README.md).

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
  `pg_terminate_backend`, `pg_read_file`, `set_config`, advisory locks, `dblink` and functions that run SQL from text
  (`query_to_xml`, `ts_stat`), also when the name is quoted. Read statements are sent one at a time over the extended
  protocol.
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
