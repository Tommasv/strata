# Database states benchmark

Measured on 2026-12-02 against Strata at commit `d557d09`; the [parallel restore](#parallel-restore) was measured
on top of `eac05a3`. The runs used about **262 MiB** of data and indexes. The figures for **1 GB are extrapolated**
from them, not measured; see [Limits of this run](#limits-of-this-run).

## Setup

- Host: Apple M4 Pro (12 cores), Docker Desktop VM with 12 CPUs and 2.84 GiB of memory, data on a named Docker
  volume inside the VM.
- Server: throw-away `mariadb:10.11.6` container with a 420 MB memory limit:
  - `innodb_buffer_pool_size = 32M`, `innodb_log_file_size = 96M`, `innodb_flush_log_at_trx_commit = 1`;
  - otherwise default settings, no binary log.
- Strata ran in a separate container on the same Docker network and was called through its HTTP API. The bench
  script polled the operation every 50 ms, so per-table times are accurate to about ±0.05 s.
- Measured per step:
  - wall time;
  - CPU time of `mariadbd` (from `/proc/<pid>/stat`), of Strata (Node `process.cpuUsage`) and of client tools;
  - bytes read and written by `mariadbd` (`/proc/<pid>/io`);
  - size of the data directory before, after and at its peak (sampled every 250 ms).
- One run per step, so expect ±20 % noise on the small numbers.

## Data

Made-up data from [`test/fixtures/bench.sql`](../test/fixtures/bench.sql) with `@scale = 0.28`:

- 7 tables with 6 foreign keys and unique and secondary indexes;
- JSON columns, a `MEDIUMTEXT` column, a view, a trigger and a procedure.

| Table | Rows | Data MiB | Index MiB |
|---|---:|---:|---:|
| `events` (the large table, JSON payload) | 420,000 | 90 | 30 |
| `orders` (JSON shipping data) | 224,000 | 38 | 18 |
| `order_items` | 560,000 | 21 | 17 |
| `customers` (JSON profile) | 56,000 | 26 | 4 |
| `products` (long text, JSON) | 5,600 | 21 | 0 |
| `categories`, `settings` | 202 | 0 | 0 |
| **Total** | 1,265,802 | **196** | **69** |

On disk the database takes about 295 MiB. `@scale = 1.2` gives 1080 MiB of data and indexes (about 1.2 GB on disk);
generating it took 25 s.

## Results

| Step | Wall | `mariadbd` CPU | Strata CPU | Written by server | Disk change | **1 GB, extrapolated** |
|---|---:|---:|---:|---:|---:|---:|
| Save state A | 3.3 s | 7.6 s | 0.3 s | 1.7 GiB | +295 MiB | ~14 s |
| Save state B (after changing data) | 3.9 s | 8.2 s | 0.3 s | 2.7 GiB | +270 MiB | ~16 s |
| Compare A with the current data | 0.5 s | 1.0 s | <0.1 s | 0.2 GiB | 0 | ~2 s |
| Restore A (current data was B) | 6.7 s | 12.8 s | 0.3 s | 2.8 GiB | +294 MiB | ~14–28 s |
| Switch to B | 3.4 s | 7.4 s | 0.2 s | 1.5 GiB | +271 MiB | ~14 s |
| Switch back to A | 3.3 s | 7.6 s | 0.2 s | 1.7 GiB | +294 MiB | ~14 s |
| Delete state B | 0.02 s | 0 s | <0.1 s | 0 | −270 MiB | <1 s |
| Delete an automatic state | 0.01 s | 0 s | <0.1 s | 0 | −311 MiB | <1 s |
| `mariadb-dump` only (178 MiB of SQL) | 1.1 s | 1.4 s | — | — | 0 | ~5 s |
| **`mariadb-dump \| mariadb`** into a new database | **6.9 s** | 8.3 s | — | 0.6 GiB | +290 MiB | **~29 s** |

The dump client took 1.0 s of CPU and the import client 1.5 s in total.

Every restore and switch kept the previous data as an automatic state. After the three restores the data directory
had grown from 518 MiB to 1946 MiB.

After switching back to A, Strata's compare showed the same row counts and table definitions as the saved state A.

The 1 GB column multiplies the measured times by 4.1 (1080 / 262 MiB), so it assumes linear scaling. With 1 GB and a
buffer pool that is small compared with the data, a run is more likely slower than that than faster. The aborted
1 GB attempt (see below) did not produce numbers to check this.

## Where the time goes

- **Copying rows is the whole cost.** Time per table during a save:

  | Table | Copy time |
  |---|---:|
  | `events` | 1.4 s |
  | `orders` | 0.8 s |
  | `order_items` | 0.6 s |
  | `customers` | 0.3 s |
  | `products` | 0.2 s |

  Reading the schema, creating the tables and taking the locks fit within one 50 ms poll.
- **The server uses about 2.3 cores** while copying (7.6 s CPU in 3.3 s): one thread for the copy plus InnoDB's
  flushing in the background. Strata itself uses almost no CPU, because it only sends SQL.
- **Writes are about 6–11× the data size** (1.7–2.8 GiB written for 262 MiB of data):
  - each page goes through the redo log, the doublewrite buffer and the data file;
  - the 32 MB buffer pool forces pages to be flushed early.

  A server with a larger buffer pool should write less.
- **Deferring secondary indexes does not help.** Copying with all indexes was compared with copying into a table
  that has only the primary key and then running `ALTER TABLE … ADD`:

  | Table | All indexes | Primary key, then indexes |
  |---|---:|---:|
  | `events` | 1.41 s | 1.72 s |
  | `order_items` | 0.62 s | 0.66 s |

  MariaDB 10.6+ already bulk-loads an empty InnoDB table when `unique_checks` and `foreign_key_checks` are off, as
  Strata sets them. Adding the foreign keys took no measurable time.
- **States are about 2× faster than a dump and import.** Restoring with `INSERT … SELECT` took 3.3 s; dump and
  import took 6.9 s.
- **Compare is cheap.** It runs `COUNT(*)` on every table of both databases.
- **Delete is instant.** It runs `DROP DATABASE`.
- **One outlier:** the first restore spent 3.1 s in "saving the current state" before copying. This step only reads
  the schema and runs one `RENAME TABLE`. In the next two switches it took less than 50 ms. The likely cause is a
  metadata lock or InnoDB background work (purge of the rows deleted just before), but it was not investigated
  further.

## Parallel restore

A restore now copies the tables over three connections, largest table first. A restore reads from
the state database, which nothing else writes to, so this needs no extra locking. Saves still copy on one connection,
because a consistent copy over several connections would need `FLUSH TABLES WITH READ LOCK`, which blocks writes on
the whole shared server.

The same data was measured twice in a row: once with the copy on one connection, once with three. The server was
restarted before each run.

| Step | One connection | Three connections | **1 GB, extrapolated (three connections)** |
|---|---:|---:|---:|
| Restore A | 6.67 s | 4.86 s | ~8–20 s |
| Of that, copying rows | 3.36 s | 1.84 s | ~8 s |
| Switch to B | 2.95 s | 1.75 s | ~7 s |
| Switch back to A | 3.39 s | 2.00 s | ~8 s |
| Save A (unchanged code path) | 3.45 s | 3.54 s | ~14 s |

- **Switching is about 1.7× faster.** The time is now bounded by the largest table: `events` took 1.5–1.8 s while
  the other tables were copied next to it.
- **Server CPU is lower or the same** (5.9–6.5 s per switch with three connections, 6.9–7.9 s with one), and the
  bytes written are the same.
- **The restored data still matched state A** in both runs (Strata's compare: same row counts and table
  definitions).
- The integration tests cover a copy that fails in one connection while the others are copying. The restore is then
  rolled back to the exact previous state.
- The first restore in each run again spent about 3 s in "saving the current state", before any copying. It is
  reproducible, but its cause is still not known.

## Possible improvements

The gains here are estimates from the numbers above, not measurements.

1. **Make the database usable sooner during a restore.**
   - Today the database has no tables between the `RENAME TABLE` and the end of the copy.
   - Copying into tables under temporary names and swapping them in with one atomic `RENAME TABLE` at the end would
     keep the old data readable until the swap.
   - It does not save time, and it needs space for one more copy until the end.
2. **Clean up automatic states more actively.** Each restore or switch costs one full copy of disk space. The
   suggestion to remove automatic states only starts after five (configurable), which is 5 GB for a 1 GB database.
3. **Find the cause of the 3 s pause** before the first restore copies anything.

## Limits of this run

- **1 GB was not measured.** The first attempt with 1080 MiB was stopped:
  - the Docker Desktop VM has only 2.84 GiB of memory, and its swap was full because other containers were running;
  - the benchmark server was killed by the out-of-memory killer three times, once by the VM-wide killer.

  A real 1 GB run needs more Docker memory (6–8 GB), and a buffer pool closer to a normal configuration
  (128 MB or more).
- The buffer pool (32 MB) is much smaller than on a typical development server, because of the memory limit above.
  This inflates the writes and probably the times.
- Single run per step and no warm-up.

## How to reproduce

The bench script imports Strata's server code and drives it over HTTP. It must run in a container that shares the
PID namespace of the MariaDB container and mounts its data volume read-only, so that it can read the server's CPU,
I/O and disk usage.

```bash
docker network create strata-bench
docker volume create strata-bench-db
docker run -d --name strata-bench-db --network strata-bench --memory 1g -v strata-bench-db:/var/lib/mysql \
    -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=1 mariadb:10.11.6 \
    --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci
```

```bash
{ echo "SET @scale = 0.28;"; cat test/fixtures/bench.sql; } | docker exec -i strata-bench-db mariadb
```

```bash
git archive HEAD | docker build --target dev -t strata-bench:local -
```

```bash
mkdir -p bench-out
docker run --rm --network strata-bench --pid container:strata-bench-db --cap-add SYS_PTRACE \
    -v strata-bench-db:/datadir:ro -v "$PWD/test/bench:/app/test/bench:ro" -v "$PWD/bench-out:/out" \
    -e BENCH_DB_HOST=strata-bench-db strata-bench:local npx tsx test/bench/states.ts
```

```bash
docker rm -f strata-bench-db
docker volume rm strata-bench-db
docker network rm strata-bench
docker image rm strata-bench:local
```

Use `@scale = 1.2` for about 1 GB. The results are written to `bench-out/results.json`.
