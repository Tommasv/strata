# Development

Back to the [README](../README.md).

Everything runs in Docker:

```bash
docker compose --profile dev run --rm dev                   # lint, typecheck, unit tests, build
docker compose --profile test run --rm test                 # integration tests against MariaDB 10.11 and PostgreSQL 17
docker compose --profile test down                          # stop the test databases
```

To run the demo with an image built from the source instead of the published one, give it its own tag:

```bash
STRATA_VERSION=dev docker compose up --build
```

The screenshots and the animation in the README come from `docs/screenshots/capture.sh`, which starts the published
image (or `STRATA_IMAGE`) with a made-up shop in a throw-away MariaDB and writes `docs/images`.

The integration tests create their own databases with made-up data in a throw-away MariaDB and PostgreSQL (`tmpfs`),
and cover browsing, editing, the editor guards, search, import/export, saving, restoring, switching, failure rollback,
crash recovery, the advisor rules, duplicating, renaming, anonymizing, schema and row comparison, live queries,
structure changes and safe imports; for PostgreSQL also schemas, collations, `CASCADE`, migrations that make two
schemas equal, live queries with and without `pg_stat_statements`, refused psql commands and states blocked by other
connections.

Stack: TypeScript, Node 24, Fastify, mysql2, pg, node-sql-parser, better-sqlite3; Vue 3, Vite, CodeMirror 6, Vue Flow.
The image contains the `mariadb`, `pg_dump` and `psql` clients for dumps and imports.

## Database engines

Every connection gets an engine object (`src/drivers/engine.ts`) with introspection, browsing, mutations, query
execution, import and export, the advisor and a state driver, plus a list of features the UI uses to hide what the
engine cannot do. MariaDB lives in `src/drivers/mariadb`, PostgreSQL in `src/drivers/postgres` and SQLite in
`src/drivers/sqlite`.
