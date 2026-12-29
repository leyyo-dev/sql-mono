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
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/sql-migrate

Versioned schema changes (migrations) and starting data (seeds) of the SQL connections of
`@leyyo/sql`, in Flyway's model: forward only, each step once, recorded in a history table on its
connection. It works on every attached connection of `postgres`, `mysql`, `mssql`, `oracle`,
`firebird` and `sqlite`, and of the NewSQL drivers of leyyo/newsql-mono, which join the same pool:
`cockroachdb`, `yugabytedb`, `tidb` and `spanner`; it never depends on a driver (sql-t348). It is the SQL area of `@leyyo/migrate` (leyyo/migrate-mono),
the engine every data source area shares (its order, history, checksums, selection, tasks and
`leyyo.migrate.*` errors); this package gives the SQL files, the history table, the locks and the
transactions.

## What it leaves out, on purpose

Following Flyway means three things an ORM's migration tool has are not here. The steps are SQL
against `@leyyo/sql`, which has no model of the tables, so there is nothing to compare a database
with. TypeORM, the usual choice under NestJS, has all three (`migration:generate`,
`migration:generate --check`, `migration:revert`), so a team coming from it gives them up:

| Not here                       | Why                                 | What a team does instead                                                                                                                                                                                                                                       |
| ------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a generator of migrations      | no model to diff with the database  | writes each step by hand; `leyyo generate migration` names the next file of the connection                                                                                                                                                                     |
| a drift check for CI           | no model to compare the schema with | relies on what the history checks: a SQL file changed after it ran is a developer error, `--dry-run` lists the pending steps, the check at start warns when the history is ahead. A statement changed without its step is found by the first call that runs it |
| `down` steps and a revert task | forward only: each step runs once   | writes a new step that fixes forward, reviewed and run in every environment like any other                                                                                                                                                                     |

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
  row; the steps before it stay applied, unless `SQL_MIGRATE_IS_ALL_OR_NOTHING` is on: then a
  failing migration takes back the migrations of its run too, with their history rows, and a
  warning names them (`Migrations taken back with the failed one`; TypeORM's `--transaction all`,
  Flyway's `group`; seeds are not affected; sql-t519, sql-t520). MySQL, Oracle, Firebird and the NewSQL databases commit DDL on their own (Firebird's takes
  effect only at commit) (or run
  it outside transactions): a failing step
  there may leave part of its statements applied (not recorded), so keep one DDL statement per
  step. A SQL file of several statements leaves a row of the kind `migration-open` in the history
  while it runs: the failure is logged with the number of its statement, and the next run warns that
  the step was cut short, also when the process died (sql-t480, sql-t481; 2026-12-25).
- **A failing statement** of a SQL file is logged before the engine's `Step failed`: `a statement
of a step failed`, with its number, the number of statements, the file (`origin`), the line it
  starts on and its text with every string literal, dollar-quoted body and comment masked
  (`sqlSplitter.mask` of `@leyyo/migrate`): a migration may hold a password or a personal value
  in a literal, and a log line leaves the service (sql-t518, nvl-1046). The message of the
  database is logged as the database wrote it, and some echo a value they could not read
  (PostgreSQL's `invalid input syntax for type integer: "..."`).
- **Statements.** A SQL file may hold several statements, split at the `;` that ends each, outside
  quotes, comments, PostgreSQL's dollar quotes and `BEGIN ... END` / `CASE ... END` blocks. A line
  of `GO` ends a batch on SQL Server; on Oracle a PL/SQL unit (`DECLARE`, `BEGIN`, `CREATE
PROCEDURE | FUNCTION | PACKAGE | TRIGGER | TYPE`) ends at a line of `/`; on Firebird a PSQL module (`EXECUTE BLOCK`, `CREATE PROCEDURE`,
  `TRIGGER`, ...) keeps the `;` of its declarations and body, and isql's `SET TERM` is read. MySQL's `DELIMITER` is
  not read; a step the splitter cannot cut is written in code, one `execute` per statement.
- **One pod.** The whole run of a connection holds its database's lock, so of several pods that
  start together one applies the steps and the others wait, then find them applied: PostgreSQL
  `pg_advisory_xact_lock`, SQL Server `sp_getapplock`, MySQL `GET_LOCK` (per database), Oracle
  `LOCK TABLE leyyo_migrations_lock IN EXCLUSIVE MODE` (a table of its own), Firebird (which has neither) a `lock` row of
  the history that is inserted and deleted again without ever being committed, so another pod's
  insert of it waits, SQLite the file's write lock, which the run's transaction takes when it starts
  (sql-t467). A pod waits at
  most the connection's statement timeout (5 min by default); on SQLite at most its busy timeout
  (`busyTimeoutMs`, 5 s by default), blocking its event loop, then the run fails with
  `SqlTimeoutError`: raise it (`SQL_SQLITE_BUSY_TIMEOUT_MS`) where the steps of a file that several
  processes migrate take longer together. MySQL, Oracle and Firebird hold the lock
  on one connection of the pool while the steps run on the others, so their pool needs at least two
  connections. **Behaviour change (2026-12-25):** on Oracle each history row is committed with its
  step, so a process that dies loses none (sql-t482); the user needs the right to create
  `leyyo_migrations_lock`. A run waits for a pod of the older version, which locks the history
  itself (sql-t488); that pod does not see the new lock, so none may start while a new one migrates. Before each step the connection of the lock is checked. On Firebird a schema
  statement of a step that meets another schema change in the database (Firebird refuses it at once
  instead of waiting) is run again by `@leyyo/sql-firebird`, so a run does not fail for it
  (sql-t407, sql-t451).
- **NewSQL.** CockroachDB takes `pg_advisory_xact_lock` keyed by `fnv64a` of the database and the
  table (it has no `hashtext()`, and its advisory locks are of the cluster), YugabyteDB
  `pg_advisory_xact_lock` as PostgreSQL, TiDB `GET_LOCK` as MySQL; their steps run beside the lock,
  each on its own, since DDL in a transaction is not atomic there. Spanner ends an idle transaction
  after 10 seconds and runs schema changes outside transactions, so it holds the lock of
  `@leyyo/lock` instead (`migrateLock` of `@leyyo/migrate`, the lock `migrate:spanner/<name>` in the
  lock store the application attaches: `LockRecords.create().configure({ store: 'main' }).attach()` of
  `@leyyo/lock-records`, or `LockCache` of `@leyyo/lock-cache` on Redis; 2026-12-02, a lease
  row in `leyyo_migrations_lease` before). A run on Spanner without a lock store stops with a
  developer error that names what to attach, and a pod whose lock was lost runs no further step.
  The other databases keep their own lock and need no lock store. Its history
  insert binds by name (`@kind`, `@version`, ...).

## Seeds

Seeds are the starting data of an environment (`DEPLOY_ENV`), applied once each, after the
migrations, with `kind` `seed` in the same history. A process that states neither `DEPLOY_ENV`
nor `NODE_ENV` runs the seeds of `production` (`deployment.environment` of `@leyyo/core`, read by
leyyo/migrate-mono), never the development seeds (sql-t349).

- **Tables of `@leyyo/entity`** are seeded in code, through the entity's repository, so system
  fields, cache invalidation and outbox events happen; upsert by fixed ids, so a seed never adds a
  second copy.
- **SQL seed files** are for plain tables only.

A seed in code runs at the end of bootstrap, once the container is ready, so it may inject a
repository; a connection its statements use opens on the first of them:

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

### Ids the database makes

A table whose ids the database makes (`AUTO_INCREMENT`, `SERIAL`, `IDENTITY`, a sequence) gives
other ids on every database a seed runs on, so a seed never writes them and never relies on them:

- A seed upserts by a natural key (a `code`, a `slug`, an e-mail address), never by the id, so a
  second run or a seed after hand-made rows changes nothing twice: `ON CONFLICT (code) DO UPDATE`
  on PostgreSQL and SQLite, `ON DUPLICATE KEY UPDATE` on MySQL, `MERGE` on SQL Server and Oracle.
  The natural key has a unique constraint.
- A row that refers to another table's row finds its id by a subquery on that row's natural key,
  never by a number written in the seed:

  ```sql
  INSERT INTO cities (code, name, country_id)
  VALUES ('ist', 'Istanbul', (SELECT id FROM countries WHERE code = 'TR'))
  ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, country_id = EXCLUDED.country_id;
  ```

- A seed in code may take the id the database made for the next row: as a row of the statement
  where the database gives one (`RETURNING id` on PostgreSQL and SQLite 3.35+, `OUTPUT INSERTED.id`
  on SQL Server), as `insertId` of the result on MySQL (`AUTO_INCREMENT`; SQLite has it too),
  else by reading the row back by its natural key (Oracle, and a MySQL upsert that changed a row):

  ```ts
  seeds.define({
    connection: 'main',
    environments: ['development'],
    version: 2,
    name: 'demo-cities',
    run: async (db) => {
      const { rows } = await db.execute<{ id: number }>(
        `INSERT INTO countries (code, name) VALUES ('TR', 'Türkiye')
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      );
      await db.execute(
        `INSERT INTO cities (code, name, country_id) VALUES ('ist', 'Istanbul', $1)
         ON CONFLICT (code) DO UPDATE SET country_id = EXCLUDED.country_id`,
        [rows[0]?.id],
      );
    },
  });
  ```

## Running

The tasks and the start switches exist once the application imports the package; an application
whose steps are SQL files only imports it for that, in `src/main.ts`:

```ts
import '@leyyo/sql-migrate';
```

| How                             | What                                                                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leyyo run sql.migrate`         | the migrations of every attached connection that has some                                                                                                                                                   |
| `leyyo run sql.seed`            | the seeds of `DEPLOY_ENV` of every attached connection that has some                                                                                                                                        |
| `... --postgres`                | only the PostgreSQL connection `main`                                                                                                                                                                       |
| `... --mysql reports`           | only the MySQL connection `reports`; `--<tech> [name]` may repeat                                                                                                                                           |
| `SQL_MIGRATE_ON_START`          | migrations at start (`leyyo start --migrate`), off by default                                                                                                                                               |
| `SQL_SEED_ON_START`             | seeds at start (`leyyo start --seed`), off by default                                                                                                                                                       |
| `SQL_MIGRATE_SHOULD_CHECK`      | with `SQL_MIGRATE_ON_START` off, a check of the history at start, on by default                                                                                                                             |
| `SQL_MIGRATE_IS_ALL_OR_NOTHING` | a failing migration takes back the migrations of its run; PostgreSQL, SQL Server and SQLite only (elsewhere `leyyo.sql.migrate.all-or-nothing-unsupported` before the first step, sql-t521), off by default |
| `sqlMigrate.migrate(...)`       | the same from code, with the arguments of the task; `sqlMigrate.seed(...)`                                                                                                                                  |

A task runs after the bootstrap stage, with the container ready; a connection that is not eager
opens on the task's first statement on it. At start, the migrations run at bootstrap right after
`SqlHost` has checked the config of the connections and opened the eager ones, and the seeds at the
end of bootstrap, after every other bootstrap hook; both before the ready stage, where servers start
to listen. They open only the connections they have steps for: a connection left for its first
statement (`@leyyo/sql`, "When a connection opens") that has no migration or seed stays closed and
opens on its first statement later. A process started for a task skips the settings at start.

A connection attached after the migrations of the start ran gets its steps in the same start: one
attached inside a bootstrap hook is migrated (or checked) and seeded at the end of bootstrap,
before the ready stage; one attached inside a ready hook at `verify`, after every ready hook and
before the application counts as running; its migrations always before its seeds, and a failing
step stops the start (sql-t456). A connection attached while the application runs gets nothing by
itself, because no start is left to fail: the application runs them and handles the error,
`await sqlMigrate.migrate(['--postgres', 'tenant-7'])`, then `sqlMigrate.seed(...)`.

An optional connection (`.optional()`) that is down at start stops nothing: the other connections
get their steps, a warning is logged, and its own run when it is back, the migrations before the
seeds, retried until they succeed (sql-t473). A required one that is down stops the start.

The application is told so, once per connection: a developer warning,
`leyyo.sql.migrate.late.source`, with the name (`connection`), the `driver`, what the start would
have run (`skipped`: `migrations`, `seeds`) and the call that runs it as its `fix`. It is logged
when at least one of `SQL_MIGRATE_ON_START` and `SQL_SEED_ON_START` is on (with both off
nothing runs at start either), never for one attached during the start, and never in a task.
Nothing is run, nothing is opened and nothing is counted for it: the pending steps are known only
from the history, which needs an open connection. An application that attaches connections while it runs
on purpose (a tenant per connection) and migrates them itself silences the key in its settings
(the warning settings of `@leyyo/core`). The warning needs `@leyyo/core` 2.0.270 or later, for `observe` of its attach watch (sql-t460; decided
2026-12-23 by proposal, by the session that works the todo, not by the user yet).

A connection that is not attached, or arguments of another form, are developer errors that list the
attached connections. Each applied step is logged at `info` with its version, name and duration.

Where the migrations do not run at start (`SQL_MIGRATE_ON_START` off, and not a task),
`SqlMigrateHost` checks them instead (`SQL_MIGRATE_SHOULD_CHECK`, on by default;
`sqlMigrate.check()` from code): it reads `leyyo_migrations` of every connection that has
migrations without the lock, and logs the warning `The history has steps the code does not` (with
`versions` and the code's `latest`) when the history holds a step the code lacks, so a pod of an
older image says its schema is ahead of it (sql-t414 on SQLite, sql-t415 on PostgreSQL, sql-t416 on
MySQL, sql-t417 on Firebird). It never creates the history: a missing table is looked up first (in
`information_schema`, `sqlite_master`, `OBJECT_ID`, `user_tables` or `RDB$RELATIONS`) and reads as
empty. A history that cannot be read is logged at `debug`. The check opens such a connection at
start like the migrations would; turn it off where a connection must stay closed until its first
statement.
