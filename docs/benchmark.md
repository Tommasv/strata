# Database states benchmark

Measured on 2026-12-06 on about **1 GB** of data and indexes (1,080 MiB, 1,157 MiB on disk), once with the copy-based
restore of Strata 0.1.0 and once with [instant restore](#instant-restore).

## Setup

- Host: Apple M4 Pro (12 cores), Docker Desktop VM with 12 CPUs and 3.8 GiB of memory, data on a named Docker volume
  inside the VM. Other containers kept running next to the benchmark.
- Server: throw-away `mariadb:10.11.6` container limited to 1,100 MB of memory without swap:
  - `innodb_buffer_pool_size = 256M`, `innodb_log_file_size = 256M`, `innodb_flush_log_at_trx_commit = 1`;
  - otherwise default settings, no binary log.
- Strata ran in a separate container limited to 512 MB on the same Docker network and was called through its HTTP
  API. The bench script polled the operation every 50 ms, so per-table times are accurate to about ±0.05 s.
- A watchdog script checked the free memory of the Docker VM every second and would have stopped the benchmark below
  350 MB, so that no other server on the VM could be hit by the out-of-memory killer. It never had to: free memory
  stayed above 1.4 GB.
- Measured per step:
  - wall time;
  - CPU time of `mariadbd` (from `/proc/<pid>/stat`), of Strata (Node `process.cpuUsage`) and of client tools;
  - bytes read and written by `mariadbd` (`/proc/<pid>/io`);
  - size of the data directory before, after and at its peak (sampled every 250 ms).
- One run per step, so expect ±20 % noise on the small numbers.

## Data

Made-up data from [`test/fixtures/bench.sql`](../test/fixtures/bench.sql) with `@scale = 1.2`, generated in 21 s:

- 7 tables with 6 foreign keys and unique and secondary indexes;
- JSON columns, a `MEDIUMTEXT` column, a view, a trigger and a procedure.

| Table | Rows | Data MiB | Index MiB |
|---|---:|---:|---:|
| `events` (the large table, JSON payload) | 1,800,000 | 380 | 117 |
| `orders` (JSON shipping data) | 960,000 | 155 | 69 |
| `order_items` | 2,400,000 | 86 | 65 |
| `customers` (JSON profile) | 240,000 | 102 | 19 |
| `products` (long text, JSON) | 24,000 | 87 | 2 |
| `categories`, `settings` | 202 | 0 | 0 |
| **Total** | 5,424,202 | **810** | **272** |

## Results

| Step | Copy restore (0.1.0) | Instant restore | Server CPU, copy / instant | Written by server, copy / instant |
|---|---:|---:|---:|---:|
| Save state A | 15.2 s | 15.5 s | 35 s / 36 s | 8.6 / 8.7 GiB |
| Save state B (after changing data) | 16.6 s | 15.7 s | 42 s / 40 s | 9.7 / 9.1 GiB |
| Compare A with the current data | 1.4 s | 1.1 s | 1.4 s / 1.2 s | 0 |
| **Restore A** (current data was B) | **9.4 s** | **0.06 s** | 30 s / 0.02 s | 8.9 GiB / 1 MiB |
| **Switch to B** | **7.8 s** | **0.06 s** | 26 s / 0.2 s | 7.9 GiB / 10 MiB |
| **Switch back to A** | **9.6 s** | **0.05 s** | 30 s / 0.02 s | 9.0 GiB / 2 MiB |
| Delete a state | 0.02 s | 0.03 s | 0 | 0 |
| `mariadb-dump` only (770 MiB of SQL) | 4.2 s | | 5.7 s | 0 |
| **`mariadb-dump \| mariadb`** into a new database | **30.4 s** | | 37 s | 2.4 GiB |

Background work of instant restore, which runs while the database is already usable:

| Step | Wall | Server CPU | Written by server |
|---|---:|---:|---:|
| Ready copy of A, right after saving A | 14.0 s | 33 s | 8.7 GiB |
| Ready copy of B, right after saving B | 14.0 s | 33 s | 7.7 GiB |
| Ready copies of A and B again, after both were used (in parallel) | 17.9 s | 57 s | 16.2 GiB |

- After switching back to A, Strata's compare showed the same row counts and table definitions as the saved state A,
  in both runs.
- Every restore and switch kept the previous data as an automatic state, as before.
- **Disk:** with the copy restore the data directory grew from 1.5 to 7.1 GiB over the run; with instant restore it
  peaked at 8.2 GiB, because each manual state is kept twice.

## Where the time goes

- **Copying rows is the whole cost** of saving and of the copy restore. Time per table during a save:

  | Table | Copy time |
  |---|---:|
  | `events` | 7.1–7.5 s |
  | `orders` | 3.4–4.0 s |
  | `order_items` | 2.6–2.9 s |
  | `customers` | 1.1–1.8 s |
  | `products` | 0.5–0.7 s |

  Reading the schema, creating the tables and taking the locks fit within one 50 ms poll.
- **Instant restore moves instead of copying.** The current tables go into the automatic state and the ready copy
  comes in, each with one atomic `RENAME TABLE`. That takes the same time for any size of database; what is left is
  recreating views, triggers and routines.
- **The cost moves to the background.** A ready copy takes about as long as a save (14 s for 1 GB). It reads from the
  saved state, which nothing writes to, so it takes no locks on the working database. Until it is ready, a restore of
  that state falls back to copying.
- **The server uses about 2.3 cores** while copying (35 s CPU in 15 s): one thread for the copy plus InnoDB's flushing
  in the background. Strata itself uses almost no CPU, because it only sends SQL.
- **Writes are about 8–9× the data size** (8–9 GiB written for 1 GB of data): each page goes through the redo log,
  the doublewrite buffer and the data file, and the buffer pool is small compared with the data.
- **Deferring secondary indexes does not help.** Copying with all indexes was compared with copying into a table
  that has only the primary key and then running `ALTER TABLE … ADD`:

  | Table | All indexes | Primary key, then indexes |
  |---|---:|---:|
  | `events` | 6.5–7.2 s | 7.7–7.9 s |
  | `order_items` | 2.9 s | 2.7–2.9 s |

  MariaDB 10.6+ already bulk-loads an empty InnoDB table when `unique_checks` and `foreign_key_checks` are off, as
  Strata sets them.
- **Saving is about 2× faster than a dump and import** (15–17 s against 30 s), and an instant restore is about 500×
  faster.

## Limits of this run

- 1 GB is the largest size that fits safely into the 3.8 GiB Docker VM next to other containers. Larger databases
  were not measured.
- The buffer pool (256 MB) is smaller than the data, which inflates the writes and probably the times. A server with a
  larger buffer pool should copy faster.
- Single run per step and no warm-up.

## How to reproduce

The bench script imports Strata's server code and drives it over HTTP. It must run in a container that shares the
PID namespace of the MariaDB container and mounts its data volume read-only, so that it can read the server's CPU,
I/O and disk usage. Check that the Docker VM has at least 2 GB of free memory first
(`docker run --rm alpine grep MemAvailable /proc/meminfo`), and never point the script at a shared server.

```bash
docker network create strata-bench
docker volume create strata-bench-db
docker run -d --name strata-bench-db --network strata-bench --memory 1100m --memory-swap 1100m \
    -v strata-bench-db:/var/lib/mysql -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=1 mariadb:10.11.6 \
    --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci \
    --innodb-buffer-pool-size=256M --innodb-log-file-size=256M
```

```bash
{ echo "SET @scale = 1.2;"; cat test/fixtures/bench.sql; } | docker exec -i strata-bench-db mariadb
```

```bash
git ls-files -co --exclude-standard | tar -cf - -T - | docker build --target dev -t strata-bench:local -
```

```bash
mkdir -p bench-out
docker run --rm --memory 512m --memory-swap 512m --network strata-bench --pid container:strata-bench-db \
    --cap-add SYS_PTRACE -v strata-bench-db:/datadir:ro -v "$PWD/test/bench:/app/test/bench:ro" \
    -v "$PWD/bench-out:/out" -e BENCH_DB_HOST=strata-bench-db -e BENCH_INSTANT_MIB=4096 \
    strata-bench:local npx tsx test/bench/states.ts
```

```bash
docker rm -f strata-bench-db
docker volume rm strata-bench-db
docker network rm strata-bench
docker image rm strata-bench:local
```

`BENCH_INSTANT_MIB=0` measures the copy restore. Recreate the data between two runs, because the script changes it.
The results are written to `bench-out/results.json`.
