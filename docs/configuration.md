# Configuration

Running Strata, the connections file, Settings and the optional Claude integration. Back to the [README](../README.md).

## Running without Docker

`docker build --target standalone --output type=local,dest=release .` writes `release/strata-<version>.tar.gz`. It
holds the server bundled into one file, the UI and prebuilt SQLite bindings for Linux (glibc and musl), macOS and
Windows on x64 and arm64, so it needs only Node 24 and no `node_modules`:

```bash
tar -xzf strata-0.11.0.tar.gz
STRATA_CONNECTIONS=./connections.yaml STRATA_DATA_DIR=./data STRATA_PORT=4590 node strata-0.11.0/server/main.mjs
```

Without Docker it listens on `127.0.0.1` only; set `STRATA_LISTEN_HOST=0.0.0.0` to reach it from other machines, and
then only with users (see [Users and sign-in](security.md#users-and-sign-in)). `strata-0.11.0/strata` is the command line
client. Dumps and SQL imports call `mariadb-dump`, `mariadb`, `pg_dump` and
`psql`, so install the clients you need on that machine; everything else works without them. With Node and the
dependencies installed, `npm run build:standalone` builds the same archive into `dist/standalone`.

## Settings

The gear in the top bar opens Settings, where you add, test, change and remove connections, set the limits below and
the Claude API key, turn Claude on per connection, and manage users and sign-in providers (see
[Users and sign-in](security.md#users-and-sign-in)). Changes apply right away, without a restart.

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

Server → Users works with whatever the user may do: on MariaDB managing other users needs `CREATE USER` and
`GRANT OPTION` on the databases it hands out (and `SELECT` on `mysql.user` to list them), on PostgreSQL `CREATEROLE`,
and changing the rights on a database's tables needs to own them.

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
