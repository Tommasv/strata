# Strata

A web UI for your MariaDB, PostgreSQL and SQLite development databases, used instead of phpMyAdmin or Adminer, that
saves the state of a database before a risky change and brings it back with one click.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/states-dark.png">
  <img alt="The States page of a shop database: three saved states, one of them the data of a git branch, each ready for an instant restore" src="docs/images/states-light.png">
</picture>

Try it with demo databases (Docker; the published image runs on amd64 and arm64):

```bash
git clone https://github.com/Tommasv/strata.git && cd strata && docker compose up
```

Then open <http://localhost:4590>.

## Save, break, restore

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/states-demo-dark.gif">
  <img alt="Saving a state of the shop database, deleting 40,000 invoices in the query editor, and restoring the saved state, after which all 43,200 invoices are back" src="docs/images/states-demo-light.gif">
</picture>

Save a state, delete most of the invoices by mistake, restore the state (confirmed by typing the database name), and
the invoices are back. Real time, nothing sped up.

Besides the everyday work (browse, filter, edit, follow foreign keys, run queries, import and export), Strata adds:

- **Database states**: a saved copy of one database on the same server, restored with one click. It works per
  database on a server other projects share, without stopping the server or touching the other databases. On MariaDB a
  ready copy makes the restore take under a second whatever the size. States can follow your git branches.
- **Query advisor**: paste a slow query and Strata explains *why* it is slow from `EXPLAIN` and the table statistics,
  and proposes a fix as a ready statement, for example
  ``ALTER TABLE `orders` ADD INDEX `idx_orders_status_created_at` (`status`, `created_at`);``.
  You can try the index, compare the plan, and remove it again. No AI and no data leave your machine.
- **Migration check** (MariaDB and MySQL): for each statement of a migration, whether the server changes the table
  instantly, in place, or by a copy that blocks writes, with the real table size and a safer form; also as a command
  for CI.
- **Anonymized copies** (MariaDB, also from MySQL 8 dumps): import a production dump with personal data replaced by
  made-up values before it reaches your database.

## A closer look

**Compare a state with the current data**, for example before and after a migration, down to the rows that changed:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/compare-dark.png">
  <img alt="Comparison of a saved state with the current database: rows removed from orders and order_items and changed in invoices" src="docs/images/compare-light.png">
</picture>

**The query advisor** names the cause in one sentence and gives the index as a statement you can try on the spot:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/advisor-dark.png">
  <img alt="The advisor on a query over invoices: a full table scan, the composite index to add and a Try this index button" src="docs/images/advisor-light.png">
</picture>

**The migration check** tells you which statement would block writes on a large table, before you deploy it:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/migration-check-dark.png">
  <img alt="The migration check on three ALTER TABLE statements: a column change that copies the orders table and blocks writes" src="docs/images/migration-check-light.png">
</picture>

**Browse and edit** with filters, foreign key links and in-place editing, and see **relations** as a diagram:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/browse-dark.png">
  <img alt="The customers table of the demo shop with made-up names, e-mails and cities" src="docs/images/browse-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/relations-dark.png">
  <img alt="Relations diagram of the shop database: orders, order items, invoices, products and customers" src="docs/images/relations-light.png">
</picture>

The screenshots use a made-up shop and are made by [docs/screenshots/capture.sh](docs/screenshots/capture.sh) from the
published image.

## What it is for

Strata is for **development and test databases**: on your machine, next to the databases of the projects you work
on, or on a shared development or staging server. Locally it runs without a login.

It is **not a backup tool and not a production admin console**. A state lives on the same server as the database, so
it does not protect against losing that server, and saving one locks the tables for writing while they are copied.
Strata can run next to a deployed project with users, roles, passkeys and sign-in providers (see
[Users, sign-in and security](docs/security.md)), but treat that as careful access for a few people, not as the way
to run a production database.

## How it compares

Checked against the public documentation of each tool in December 2026. "–" means the feature is not described there.

**Database GUIs**

| | Strata | [phpMyAdmin](https://docs.phpmyadmin.net/) | [Adminer](https://www.adminer.org/) | [DBeaver Community](https://dbeaver.io/) |
|---|---|---|---|---|
| Runs as | Web UI in a Docker container | PHP web application | One PHP file | Desktop application |
| Databases | MariaDB, PostgreSQL, SQLite | MySQL, MariaDB | MySQL, MariaDB, PostgreSQL, CockroachDB, SQLite, MS SQL, Oracle; more with plugins | 350+ database drivers |
| Browse, edit, SQL editor, import and export | Yes | Yes | Yes | Yes |
| Save and restore the state of a database | Yes, one click | – (export and import) | – | – |
| Advice | Rule-based query advisor with index statements | Suggestions on server configuration | – | Execution plan viewer |
| Schema comparison | Yes, also with a saved state | – | – | Enterprise and Ultimate editions |
| Migration check | MariaDB and MySQL | – | – | – |
| License | MIT | GPL 2 | Apache 2.0 or GPL 2 | Apache 2.0 |

phpMyAdmin, Adminer and DBeaver are mature projects with many years of use and contributors. Adminer and DBeaver
support far more database systems than Strata, and DBeaver has many tools Strata does not (ER diagram editing, data
transfer between systems, a desktop workflow). Pick Strata when database states and the advisor matter more to you
than breadth.

**Database states and branching**

| | Strata | [Neon](https://neon.com/docs/introduction/branching) | [DBLab Engine](https://github.com/postgres-ai/database-lab-engine) |
|---|---|---|---|
| Databases | MariaDB, PostgreSQL, SQLite | PostgreSQL | PostgreSQL |
| Where it runs | Next to the database server you already have, unchanged | Neon's serverless platform | Self-hosted, in any cloud or on premises |
| How a copy is made | A full copy of one database on the same server (a template copy in PostgreSQL, a file copy in SQLite) | Copy-on-write branch | Copy-on-write thin clone on ZFS or LVM |
| Space per copy | As much as the database (twice with the MariaDB ready copy) | Only what changes | Only what changes |
| Going back | To any named state you saved | To any point in time within the history window | To a clone of a saved snapshot |
| Cost and license | Free, MIT | Hosted service with a free plan and paid plans | Free core under Apache 2.0, paid editions |

Neon and DBLab are built for PostgreSQL at any size and share unchanged data between copies. Strata copies the whole
database, which suits development databases of up to a few gigabytes, and works for MariaDB and SQLite too, on the
server you already run.

## Using your own databases

Run the published image without the demo databases and add your servers in Settings (the gear in the top bar):

```bash
docker run -d --name strata -p 127.0.0.1:4590:80 -v strata-data:/app/data ghcr.io/tommasv/strata:0.12
```

Strata then runs at <http://localhost:4590>. A server running on your machine is reachable from the container as
`host.docker.internal` (Docker Desktop; on Linux add `--add-host=host.docker.internal:host-gateway`), and a server in
a Docker network after `docker network connect <network> strata`.

You can also write the connections in a file (see [connections.example.yaml](connections.example.yaml)) and point the
compose file at it (the demo databases still start next to it):

```bash
STRATA_CONNECTIONS_FILE=./my-connections.local.yaml docker compose up strata
```

The image contains a `strata` command for scripts and CI, for example to save a state before a migration:

```bash
docker exec strata strata save shop "Before migration" && ./migrate
```

With the compose file use `docker compose exec strata strata …` instead. To run Strata without Docker, see
[Running without Docker](docs/configuration.md#running-without-docker).

## Documentation

- [Features](docs/features.md): states, migrations, the query check, the command line, the migration check, collected
  queries, data per git branch, anonymized copies, live and slow queries, processes, database users and the advisor
  rules.
- [PostgreSQL and SQLite](docs/databases.md): where they work differently.
- [Configuration](docs/configuration.md): running without Docker, Settings, the connections file, environment
  variables, database privileges and asking Claude about a query.
- [Users, sign-in and security](docs/security.md): users, passkeys, sign-in providers, production and the guards on
  writes.
- [Development](docs/development.md): tests and the structure of the code.
- [Changelog](CHANGELOG.md)

## Project status

Strata is a personal project. I fix mainly what I use myself, but bug reports and ideas are welcome in the
[issues](https://github.com/Tommasv/strata/issues). It is written with the help of AI and covered by unit tests and by
integration tests against real MariaDB, PostgreSQL and SQLite databases.

## Related tools

Other tools from the same family:

- [Hayloft](https://github.com/Tommasv/hayloft): S3-compatible object storage for local development and tests, with a
  file browser and a live request log.
- [Postroom](https://github.com/Tommasv/postroom): a local inbox that catches email, SMS and push in development and
  checks how each email renders.
- [Docket](https://github.com/Tommasv/docket): a background job queue that needs nothing but PostgreSQL, with a
  dashboard.
- [Source Cascade](https://github.com/Tommasv/source-cascade): queries several unreliable sources in order, falls back
  on outages and keeps the provenance of every answer.

## License

[MIT](LICENSE)
