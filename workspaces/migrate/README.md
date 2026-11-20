<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██
                    ░██
 ░███████  ░████████░██
░██       ░██    ░██░██
 ░███████ ░██    ░██░██
       ░██░██   ░███░██
 ░███████  ░█████░██░██
                 ░██
                 ░██

               ░██                            ░██
                                              ░██
░█████████████ ░██ ░████████░██░████░██████░████████░███████
░██   ░██   ░██░██░██    ░██░███         ░██  ░██  ░██    ░██
░██   ░██   ░██░██░██    ░██░██     ░███████  ░██  ░█████████
░██   ░██   ░██░██░██   ░███░██    ░██   ░██  ░██  ░██
░██   ░██   ░██░██ ░█████░██░██     ░█████░██  ░████░███████
                         ░██
                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 migration
🟩 seed

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-migrate

Versioned schema changes (migrations) and starting data (seeds) of the SQL connections of
`@leyyo/sql`, in Flyway's model: forward only, each step once, recorded in a history table on its
connection. It works on every attached connection of `postgres`, `mysql`, `mssql`, `oracle` and
`sqlite`, and of the NewSQL drivers of leyyo/newsql-mono, which join the same pool:
`cockroachdb`, `yugabytedb`, `tidb` and `spanner`; it never depends on a driver. It is the SQL area of `@leyyo/migrate` (leyyo/migrate-mono),
the engine every data source area shares (its order, history, checksums, selection, tasks and
`leyyo.migrate.*` errors); this package gives the SQL files, the history table, the locks and the
transactions.

## Steps

SQL files live in the application's assets, by the connection's type and name, so a project with
PostgreSQL and MySQL keeps them apart:

```text
src/assets/migrations/{tech}/{connection}/V{version}__{name}.sql
src/assets/seeds/{tech}/{connection}/{environment}/S{version}__{name}.sql

src/assets/migrations/postgres/main/V001__create_orders.sql
src/assets/seeds/postgres/main/development/S001__demo_customers.sql
```

Steps in code run with them, in one order by version; a version given twice is a developer error:

```ts
import { migrations, seeds } from '@leyyo/sql-migrate';

migrations.define({
  connection: 'main',
  version: 2,
  name: 'fill-totals',
  up: async (db) => {
    await db.execute('UPDATE orders SET total = price * quantity');
  },
});
```

- **History.** `leyyo_migrations` on each connection, created when missing: `kind` (`migration`
  or `seed`), `version`, `name`, `checksum` (SHA-256 of a SQL file, `null` for a step in code),
  `applied_at`, `duration_ms`. A SQL file changed after it ran is a developer error and nothing
  runs; a step in the history that no longer exists is a warning. Fix a mistake with a new step.
- **Transactions.** On PostgreSQL, SQL Server and SQLite every step runs in a transaction (a
  savepoint of the run's transaction), so a failing step leaves neither its DDL nor its history
  row; the steps before it stay applied. MySQL, Oracle and the NewSQL databases commit DDL on their own (or run
  it outside transactions): a failing step
  there may leave part of its statements applied (not recorded), so keep one DDL statement per
  step.
- **Statements.** A SQL file may hold several statements, split at the `;` that ends each, outside
  quotes, comments, PostgreSQL's dollar quotes and `BEGIN ... END` / `CASE ... END` blocks. A line
  of `GO` ends a batch on SQL Server; on Oracle a PL/SQL unit (`DECLARE`, `BEGIN`, `CREATE
PROCEDURE | FUNCTION | PACKAGE | TRIGGER | TYPE`) ends at a line of `/`. MySQL's `DELIMITER` is
  not read; a step the splitter cannot cut is written in code, one `execute` per statement.
- **One pod.** The whole run of a connection holds its database's lock, so of several pods that
  start together one applies the steps and the others wait, then find them applied: PostgreSQL
  `pg_advisory_xact_lock`, SQL Server `sp_getapplock`, MySQL `GET_LOCK` (per database), Oracle
  `LOCK TABLE leyyo_migrations IN EXCLUSIVE MODE`, SQLite the file's write lock. A pod waits at
  most the connection's statement timeout (5 min by default). MySQL and Oracle hold the lock on
  one connection of the pool while the steps run on the others, so their pool needs at least two
  connections; on Oracle the history rows are committed when the run ends.
- **NewSQL.** CockroachDB takes `pg_advisory_xact_lock` keyed by `fnv64a` of the database and the
  table (it has no `hashtext()`, and its advisory locks are of the cluster), YugabyteDB
  `pg_advisory_xact_lock` as PostgreSQL, TiDB `GET_LOCK` as MySQL; their steps run beside the lock,
  each on its own, since DDL in a transaction is not atomic there. Spanner ends an idle transaction
  after 10 seconds and runs schema changes outside transactions, so it holds a lease row instead
  (`leyyo_migrations_lease`, `migrateLease` of `@leyyo/migrate`): each take, renewal and release is
  a short read-write transaction, and a pod whose lease ran out runs no further step. Its history
  insert binds by name (`@kind`, `@version`, ...).

## Seeds

Seeds are the starting data of an environment (`DEPLOY_ENV`), applied once each, after the
migrations, with `kind` `seed` in the same history.

- **Tables of `@leyyo/entity`** are seeded in code, through the entity's repository, so system
  fields, cache invalidation and outbox events happen; upsert by fixed ids, so a seed never adds a
  second copy.
- **SQL seed files** are for plain tables only.

A seed in code runs once every connection is open and the container is ready, so it may inject a
repository:

```ts
import { inject } from '@leyyo/core';
import { seeds } from '@leyyo/sql-migrate';
import { RoleRepository } from './roles/role.repository.ts';

seeds.define({
  connection: 'main',
  environments: ['development', 'test'],
  version: 1,
  name: 'default-roles',
  run: async () => {
    const roles = inject(RoleRepository);
    await roles.upsert({ id: 'role-admin', name: 'Admin' });
    await roles.upsert({ id: 'role-viewer', name: 'Viewer' });
  },
});
```

## Running

| How                       | What                                                                       |
| ------------------------- | -------------------------------------------------------------------------- |
| `leyyo run sql.migrate`   | the migrations of every attached connection that has some                  |
| `leyyo run sql.seed`      | the seeds of `DEPLOY_ENV` of every attached connection that has some       |
| `... --postgres`          | only the PostgreSQL connection `main`                                      |
| `... --mysql reports`     | only the MySQL connection `reports`; `--<tech> [name]` may repeat          |
| `SQL_MIGRATE_ON_START`    | migrations at start (`leyyo start --migrate`), off by default              |
| `SQL_SEED_ON_START`       | seeds at start (`leyyo start --seed`), off by default                      |
| `sqlMigrate.migrate(...)` | the same from code, with the arguments of the task; `sqlMigrate.seed(...)` |

A task runs after the bootstrap stage, with every connection open and the container ready. At
start, the migrations run at bootstrap right after `SqlHost` opened the connections, and the seeds
at the end of bootstrap, after every other bootstrap hook; both before the ready stage, where
servers start to listen. A process started for a task skips the settings at start. A connection
that is not attached, or arguments of another form, are developer errors that list the attached
connections. Each applied step is logged at `info` with its version, name and duration.
