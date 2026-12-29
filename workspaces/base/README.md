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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/sql

The SQL base of the Leyyo platform for Node.js. A driver (`@leyyo/sql-postgres`,
`@leyyo/sql-sqlite`, ...) creates a named connection; this package gives every connection the same
setup, the same `execute` and the same errors, and puts them into the lifecycle and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectSql, type SqlBase } from '@leyyo/sql';
import { SQL_POSTGRES_CONFIG, SqlPostgres } from '@leyyo/sql-postgres';

SqlPostgres.configure(SQL_POSTGRES_CONFIG); // `main`, reads SQL_POSTGRES_*
SqlPostgres.create('reports') // reads SQL_POSTGRES_REPORTS_*
  .configure(SQL_POSTGRES_CONFIG)
  .native({ application_name: 'reports' }) // the library's own options
  .attach(); // opens on its first statement, closes at shutdown

@Injectable()
class ReportService {
  @InjectSql('reports')
  accessor db!: SqlBase;
  @InjectSql(SqlPostgres, 'reports')
  accessor pg!: SqlPostgres; // typed `native`

  async totals(): Promise<unknown[]> {
    const { rows } = await this.db.execute('SELECT * FROM totals WHERE year = $1', [2026]);
    return rows;
  }
}
```

## Setup

Every driver (the leyyo `dsr` rule) has a DI class `Sql{Driver}`, its setup `Sql{Driver}Setup`, an
options type `Sql{Driver}Options`, a config class `Sql{Driver}Config` and its FQN
`SQL_{DRIVER}_CONFIG`. `create(name?)` gives the setup; the name is `main` without one.

| Method               | Takes                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `.configure(value)`  | required, once: the options, or the config (FQN, class or arrow), read at bootstrap          |
| `.native(options)`   | optional, once: the library's own options, which no environment variable carries             |
| `.hook(h, options?)` | optional, repeatable: a hook of this connection only (see "Hooks")                           |
| `.optional()`        | optional, once: the application starts without it (see "Optional connections")               |
| `.uniques(map)`      | optional, once: the fields of unique constraints (see "A taken unique value ...")            |
| `.attach()`          | adds the connection to the pool; it opens on its first statement, or at bootstrap when eager |

The config of a driver is an on-demand section: an application that gives options sets none of
its keys. A connection named other than `main` reads `SQL_{DRIVER}_{NAME}_*` from a fork the
driver makes for the name. Never pass `config.get(...)` to `.configure(...)`: the config is loaded
after `.attach()`.

| Member                                      | What it does                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `execute(sql, params?)`                     | one statement, parameters as the database writes them; `{ rows, affected, insertId? }`                                      |
| `transaction(work, options?)`               | the statements of `work` committed together, or rolled back together                                                        |
| `stream(sql, params?)`                      | the rows of a select as they come (`for await`)                                                                             |
| `batch(sql, paramSets)`                     | one statement for many parameter sets, all or none; `{ affected }`                                                          |
| `native`                                    | the library's client (a pool), once the connection is open                                                                  |
| `connectionScope`                           | `process` (the default) or `request`: how long the client lives; `request` is reserved, every driver refuses it (see below) |
| `mapError(e, op?)`                          | turns an error of `native` into the classes below                                                                           |
| `sqls.get(name?)`, `sqls.get(Class, name?)` | the connection of a name (`main` without one), typed by its class                                                           |

Errors: `SqlUnavailableError` (503), `SqlTimeoutError` (504: a statement timeout, a lock or a
busy file waited for too long, no free connection of the pool in time, a stream whose reader stopped
reading, a statement the server interrupted), `SqlQuotaError` (429: a limit of the server, too many
connections or no resources left for now; a busy server never marks the connection down; sql-t195, sql-t245), `SqlDuplicateError` (409: a unique constraint or a primary key, the
row is there already), `SqlIntegrityError` (422: a foreign key, check or not-null constraint),
`SqlDeadlockError` (409), `SqlAuthenticationError` (500: refused credentials or rights, a problem of the setup),
`SqlRaisedError` (the database's own message), `SqlQueryError` and `SqlDatabaseError` for anything
else. The original error is the cause.

### Connection scope

`connectionScope` of the options (`SqlConnectionScope`) says how long the client lives: `process`
(the default) opens it once (at bootstrap when it is eager, else on its first statement) and shares
it with every call until shutdown, so `native` is one object for the process. `request` is for
runtimes that forbid reusing a socket across requests (Cloudflare Workers): one client per request,
so `native` belongs to the request that reads it and is never kept in a field or across requests.
The drivers of this repository run on Node.js pools and take `process` only; `request` on them is a
developer error at attach (`leyyo.sql.unsupported-scope`). A driver that runs per request (an edge
driver) adds it to its `connectionScopes`.

A connection of the `request` scope never opens at start, also on a driver that opens at start by
default: `eager: true` in its options, or `SQL_{DRIVER}_EAGER` in its driver's config, is the
developer error `leyyo.sql.eager-request`, at `.attach()` for options in code or at start for a
config, and `SQL_EAGER=true` fails the start with it too while such a connection is attached (sql-t300).

### A taken unique value as the error of its field

"This e-mail is taken" is no validation rule (a check before the write races, and an async check
tells strangers which accounts exist): the unique constraint guards, and the write's error names
the field. `SqlDuplicateError` carries `constraint`, `table` and `fields` (the columns of the key,
typed as `error.table` and `error.fields`), never the values (sql-t284, sql-t288):

| Database   | `table` | `fields`                                                        |
| ---------- | ------- | --------------------------------------------------------------- |
| PostgreSQL | yes     | from `detail` (`Key (email)=(...)`)                             |
| SQLite     | yes     | from the message (`UNIQUE constraint failed: users.email`)      |
| Oracle     | 23ai    | from the message of 23ai (`... columns (EMAIL)`), in lower case |
| MySQL      | 8.0.19+ | declared with `.uniques(...)`                                   |
| SQL Server | yes     | declared with `.uniques(...)`                                   |

`.uniques(...)` of the setup maps a constraint or index name (or `table.name`, for MySQL's
`PRIMARY`) to the fields it keeps unique; names are compared without regard to case, and a declared
constraint wins over what the database tells. A key over an expression (`lower(email)`) has no
fields unless declared. The service throws its own error of the field, one class for the kind with
the field in its params, and a front end shows it under that field:

```ts
SqlMssql.create()
  .configure(SQL_MSSQL_CONFIG)
  .uniques({ uq_users_email: ['email'], 'users.PRIMARY': ['id'] })
  .attach();

try {
  await db.execute('INSERT INTO users (id, email) VALUES (@id, @email)', { id, email });
} catch (e) {
  if (e instanceof SqlDuplicateError && e.fields.includes('email')) {
    throw new FieldTakenError({ entity: 'user', field: 'email' });
  }
  throw e;
}
```

```ts
const total = await db.transaction(
  async (tx) => {
    await tx.execute('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [amount, from]);
    await tx.execute('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [amount, to]);
    return amount;
  },
  { isolation: 'serializable', retries: 3 },
);
for await (const row of db.stream<Order>('SELECT * FROM orders')) { ... }
await db.batch('INSERT INTO tags (id, name) VALUES ($1, $2)', tags.map((t) => [t.id, t.name]));
```

- `transaction` runs `work` on one connection of the pool: committed when it ends, rolled back
  when it throws, which it throws again as it is (an error of the work's own code is never
  mapped to a SQL error class); a COMMIT the database refuses (PostgreSQL answers ROLLBACK for a
  transaction a failed statement aborted) throws too; a statement after the work ended is a developer error
  (`leyyo.sql.transaction-ended`; sql-t68, sql-t74). `isolation` (`SqlIsolation`: `read-uncommitted`,
  `read-committed`, `repeatable-read`, `serializable`) and `isReadOnly` are the database's own;
  one it has not is a developer error (`leyyo.sql.unsupported-transaction`: SQL Server has no
  read-only transaction). Oracle runs the next stronger level it has, SQLite always serializable (sql-t341, sql-t342).
  On SQLite a transaction takes the file's write lock when it starts, a read-only one takes none (sql-t466).
  `retries` runs the whole work again after a `SqlDeadlockError` (a deadlock, a serialization
  failure), waiting 50, 100, 200... ms (at most 1 s, each spread by ±20 %, through `retryTool` of
  `@leyyo/util-retry`); the work then does nothing but its statements. Without it the work runs
  once, on every driver, also those of leyyo/newsql-mono (sql-t70). `signal` of the options ends the waits:
  the last `SqlDeadlockError` is thrown.
- `outsideTransaction(work)` runs `work` outside the open transaction, on other connections of the
  pool: what it writes is kept when the transaction is rolled back (a counter, an audit line;
  sql-t502). The transaction keeps its connection and locks meanwhile, so the pool needs a second one.
- Open transactions leave one connection of the pool free for that work: with `pool.max` 10 at most
  9 are open at once, and the next one waits for its turn, at most `pool.acquireTimeoutMs`
  (`SqlTimeoutError`, `op` `acquire`). Work beside an open transaction (`outsideTransaction`,
  `requires-new`) never waits for a turn. A pool of one has none to leave. Work beside that needs
  a third connection of its own may still wait for good (until the timeout) in a full pool.

  **Behaviour change (2026-12-26):** transactions could take the whole pool; when each then needed a second
  connection (a counter), all of them waited for each other and failed after the timeout
  (sql-t513, sql-t514). A pool of 2 runs one transaction at a time now: raise `pool.max` where two
  must be open at once.

- `stream` reads rows as they come where the library can (a server-side cursor on PostgreSQL,
  row streams on MySQL, SQL Server and Oracle, `iterate` on SQLite); breaking off the loop ends
  the statement. In a transaction `tx.stream` reads through the transaction's connection
  (whole on MySQL and SQL Server, whose connection runs one statement at a time).
- `batch` runs in a transaction of its own (or the one it is in): Oracle with `executeMany`, the
  others one set after another.
- Inside the work of a transaction, every `execute`, `stream` and `batch` of the same connection
  (a repository's, which knows no `tx`) runs in it, and a `transaction(...)` of the connection
  joins it; work that goes on after the transaction ended (a task it started) runs outside it.
- `tx.afterCommit(work)` runs `work` once the transaction committed, in the order given, and
  never after a rollback; in a transaction that joined an open one it waits for that one's commit.
  A throw of the work is logged and changes nothing else (sql-t354, sql-t355). The memory outbox of
  `@leyyo/outbox` sends its messages from there.
- SQLite has one connection: a transaction or a stream holds it, and other statements wait. A
  statement that leaves the transaction while it holds the connection (`@Transactional` with
  `requires-new` or `not-supported` inside one) would wait forever; it is a developer error
  (`leyyo.sql.sqlite.statement-in-transaction`).

Adapters that must join an existing transaction can call `db.activeTransaction(tx)` to check
whether the given transaction is still live and belongs to that connection. Pass the connection
itself, or omit the argument, to resolve its current transaction from the async scope. A foreign
or expired transaction, or a connection with no active scope, returns `undefined`. This lookup
does not borrow a database connection. `db.rootTransaction(tx)` takes the same argument and gives
the outermost transaction: the same object in the transaction and in every savepoint of it, the
key for what an adapter remembers per transaction.

`db.activeNative()` gives the client of the driver's library that holds that transaction, for an
ORM or a query builder that shares the connection and must run its own statements inside it
(`@Transactional` around Drizzle, Prisma, Kysely or knex code). It takes the same argument as
`activeTransaction` (nothing or the connection for the running call, or a `tx`; a savepoint gives
the client of its transaction) and is `undefined` without an open transaction, so one line picks
the right client:

```ts
const client = db.activeNative() ?? db.native; // the transaction's client, else the pool
```

| Driver     | `activeNative()` inside a transaction                                     |
| ---------- | ------------------------------------------------------------------------- |
| PostgreSQL | pg's `PoolClient`                                                         |
| MySQL      | mysql2's promise `PoolConnection`                                         |
| SQL Server | mssql's `Transaction`; a statement is `new mssql.Request(transaction)`    |
| Oracle     | oracledb's `Connection`                                                   |
| Firebird   | node-firebird's `Transaction`                                             |
| SQLite     | the `DatabaseSync` (the same object as `native`, held by the transaction) |

The client belongs to the transaction; the caller only borrows it for statements:

- **May:** run statements on it, and set, release and roll back to savepoints of its own.
- **Never:** commit or roll back the transaction (`COMMIT`, `ROLLBACK`, `client.commit()`,
  `autoCommit: true` on Oracle, DDL that commits by itself), begin another one on it, release,
  close or destroy it, change its session for later callers, or keep it: after the commit or
  rollback it is back in the pool and serves other callers. Read `activeNative()` where it is
  used, each time.
- Its statements are not counted, timed or logged by the connection, and its errors are the
  library's own; `db.mapError(e)` turns them into the error classes of the package.
- A driver whose transactions hold no client of its library throws `leyyo.sql.no-transaction-native`
  inside a transaction instead of answering `undefined`: falling back to the pool would run the
  statements outside the transaction without a sign (sql-t419, sql-t420; on every driver sql-t421).

### `@Transactional`

A service method runs in a transaction of a connection, Spring's way; its repositories need no
`tx`:

```ts
@Injectable()
class TransferService {
  @Transactional({ isolation: 'serializable' })
  async transfer(from: string, to: string, amount: number): Promise<void> {
    await this.accounts.debit(from, amount); // sqls.get().execute(...) inside
    await this.accounts.credit(to, amount); // the same transaction
  }
}
```

- `database` names the connection (`main` by default); `isolation`, `isReadOnly` and `retries`
  are those of `transaction(...)`.
- `propagation` (`SqlPropagation`) decides what an open transaction of the connection does:
  `required` (the default) joins it or opens one; `requires-new` opens its own while the caller's
  waits; `supports` joins it or runs without one; `mandatory` needs one
  (`leyyo.sql.transaction-required`); `never` refuses one (`leyyo.sql.transaction-refused`);
  `not-supported` runs outside it; `nested` runs after a savepoint of it, so a throw undoes only
  its own statements and the caller may catch it and commit the rest, or opens one when none is
  open. `requires-new` and `not-supported` take a second connection of the pool: with one
  connection (a pool of 1, SQLite) they wait for the caller's transaction.
- `db.savepoint(work)` is the same in code: inside an open transaction of the connection, `work`
  runs after a savepoint (`SAVEPOINT`; `SAVE TRANSACTION` on SQL Server), rolled back to when it
  throws, released when it ends (Oracle and SQL Server release savepoints only with the
  transaction); its `afterCommit` work runs after the outer commit, never after a rollback to it.
  Without an open transaction it is `leyyo.sql.savepoint-outside`. Savepoints of one transaction
  run one after another; two at once on its one connection would undo each other's statements.
- Only for methods that return a promise (`leyyo.sql.transactional-not-async`). A virtual layer
  (`@leyyo/sql-knex`, `@leyyo/sql-kysely`) runs its own statements on the native client and does
  not join it.

`@leyyo/sql-testing` has `sqlSuite`, the tests every driver passes. A driver's config uses
`SqlPoolConfig` for its `pool` fields.

## When a connection opens

A connection opens on its first statement unless it is eager:

| Connection                                                              | Opens                                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------- |
| eager: `.configure({ eager: true })`, `SQL_{DRIVER}_EAGER`, `SQL_EAGER` | at bootstrap                                               |
| Oracle in thick mode (`libDir`), unless `eager: false`                  | at bootstrap (see `@leyyo/sql-oracle`)                     |
| any other                                                               | on its first `execute`, `transaction`, `stream` or `batch` |

```ts
SqlPostgres.configure(SQL_POSTGRES_CONFIG); // checked at start, opened by its first statement
SqlPostgres.named('reports').configure({ ...options, eager: true }); // opened at bootstrap
```

- The config of every connection is read and checked at bootstrap, opened or not: a missing or
  wrong key stops the start (`ConfigLoadError`) though nothing connects.
- A connection may be attached later than that: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config, loaded with `await import(...)`), or while the
  application runs. `SqlHost` takes it in as it is attached, nothing to declare: its first
  statement opens it, it has its health check and closes at shutdown. During the start its config
  is checked and an eager one opened before the application runs, so a wrong key or an
  unreachable server still stops the start (the `ready` or `verify` hook `SqlHost.connectLate`);
  while the application runs such a failure is logged as an error and the statement fails
  (sql-t437 … sql-t442, sql-t444). `@OnBootstrap({ before: [SqlHost] })` is not needed for it
  (it works too, sql-t443). The module of `@leyyo/sql` (or a driver) must be imported before
  `lifecycle.start()`, as for every class with hooks: a host first loaded by an `import()` inside
  a hook never joins the start.
- A config reference the driver cannot read is a developer error with core's keys, the same in every
  area: `leyyo.core.config.no-config` when the setup is built (`.attach()`, or the start for a setup
  that is not attached) and the driver has no config, so it takes options only, or its config is not
  a `@Config` class (for a name other than `main`); `leyyo.core.config.wrong-config` when the
  options are read at start and the reference names another driver's config. Both carry `area`
  (`sql`) and `name` (the connection) in their params; `wrong-config` adds `expected` and `actual`,
  the two config classes.
- A connection that opens on its first statement loads its driver's library then (the driver
  imports it with `await import(...)`), so a process whose connection is never used never loads
  `pg`, `mysql2`, `mssql`, `oracledb` or `node:sqlite` (sql-t304, sql-t337). That first statement pays the connect and
  the load, and a wrong password or an unreachable server shows on it, not at start. Concurrent
  first statements share one open.
- A first open that fails costs that statement: a required connection fails it with the mapped
  error (`SqlUnavailableError` for a refused connection) and tries again on its next statement; an
  optional one is marked down, fails its statements at once and is opened again in the background
  (see "Optional connections").
- `SQL_EAGER` (`SqlConfig`, `SQL_CONFIG`) wins over `SQL_{DRIVER}_EAGER` and `eager` of every
  connection: `true` opens every connection at bootstrap, `false` leaves every one for its first
  statement. Turn it on where a late credential error or the cost of the first statement matters
  more than a faster start.
- A connection named other than `main` reads its own key, `SQL_{DRIVER}_{NAME}_EAGER`
  (`SQL_POSTGRES_REPORTS_EAGER`).
- `.native` of a connection that has not opened yet throws `leyyo.sql.not-open`: read it after a
  statement of the connection, `await sqls.get(SqlPostgres, 'reports').connect()` before it, or
  make the connection eager.
- The migrations and seeds of `@leyyo/sql-migrate` that run at start open only the connections
  they have steps for; knex and Kysely open a connection they share at their own start (see their
  READMEs); an optional one that is down there does not stop the start, and their `native` fails
  with `SqlUnavailableError` until it is back.
- After shutdown nothing opens a connection again: its statements fail with `SqlUnavailableError`.
- `connection.$leyyo.isEager()` tells what the settings decided, once the config is loaded.

## Optional connections

Every connection is required: an eager one that cannot open at bootstrap stops the start, and one
left for its first statement fails that statement. A connection the application can run without
says so where it is defined:

```ts
SqlPostgres.named('reports').configure(SQL_POSTGRES_CONFIG).optional();
```

When it cannot open (at bootstrap or on its first statement), it is logged once as down
(`connections` of `@leyyo/core`) and tried again in the background; its statements fail at once with
`SqlUnavailableError` until it is back, logged once too. A statement that fails with
`SqlUnavailableError` marks it down the same way; no other class does (a timeout or a refused right
fails only that statement). Its health check shows `required: false`, and `usedBy` lists the classes
that inject it (`@InjectSql`).

## Health and metrics

`SqlHost` registers a non-critical health check per connection, `sql-<name>` (`ping`), in
`healthChecks` of `@leyyo/core`; a connection that has not opened yet is opened by the check when it is
required (`@leyyo/core` opens an idle required connection for its check, so readiness tells a
database that is down from the first probe: `DEGRADED`, or `DOWN` with
`INFRA_CRITICAL_REQUIRED=true`), and is `UP` (idle) without a ping when it is optional (sql-t304),
and `sqlMetrics` measures the statements through `metricFactory` of
`@leyyo/core`, creating its metrics at their first use:

| Metric                       | Labels                 |
| ---------------------------- | ---------------------- |
| `sql_queries_total`          | `connection`, `result` |
| `sql_query_duration_seconds` | `connection`           |

`result` is `ok` or `error`. Every statement counts once: one of `execute` or of a transaction, a
stream (timed until its last row is read; a reader that stops early ends it `ok`) and a `batch`,
whether the driver sends its sets at once (Oracle's `executeMany`) or one after the other. `ping`
is not measured, and the SQL text never becomes a label (sql-t101).
The package never depends on `@leyyo/app-infra`: when the application imports it, it plugs
itself into these contracts, runs the checks and serves the metrics; without it nothing is checked
or measured (sql-t343). A test plugs the recorder of `testTool.infra()` (`@leyyo/core/testing`) instead.

## Statement log

Every statement a connection sends is written as a `debug` line of the logger
`leyyo.sql.SqlStatements`, named `sql statement`, with its duration (`durationMs`) and these
fields:

| Field              | Value                                                                   |
| ------------------ | ----------------------------------------------------------------------- |
| `database`         | the name of the connection (`main`)                                     |
| `tech`             | the driver (`postgres`)                                                 |
| `op`               | `execute`, `stream` or `batch`                                          |
| `isInTransaction`  | whether it ran in a transaction (`transaction(...)`, `@Transactional`)  |
| `sql`              | the text, as it was sent                                                |
| `params`           | the parameters of `execute` and `stream`; never those of a `batch`      |
| `sets`             | the number of parameter sets of a `batch`                               |
| `result`           | `ok` or `error`                                                         |
| `rows`, `affected` | the rows given back (of a stream: read) and changed, when it ended `ok` |
| `error`            | the class of the error, when it ended `error`; never its message        |

It is off unless `debug` is on for that logger: `LOG_LEVEL=debug`, or only the statements with
`LOG_LEVELS_RULES=leyyo.sql.SqlStatements=debug` of `@leyyo/log-levels` (leyyo/log-mono). While it
is off, nothing is built for it. The parameters are masked by the logger like every field: a named
parameter by the PII keys (`@email`, `@password`), any value by the known personal data and its
shape (an e-mail address, a phone number). `ping` writes no line. The statements a virtual layer
sends on the pool itself (`@leyyo/sql-knex`, `@leyyo/sql-kysely`) are logged by its library
(knex's `query` event, Kysely's `log`).

Hooks never carry statements: they tell what a connection is, not what it does (`docs/hooks.md`
of leyyo/common-mono, "Metadata, never measurements"; sql-t344).

## Hooks

An application that keeps a registry of its sources (or any other listener) attaches hooks to the
pool; they are told when a connection opens and closes:

```ts
sqls.hook({ opened: (e) => registry.add(e), closed: (e) => registry.remove(e) });
sqls.hook(transport, { digestKey: { id: 'k1', secret: hookKey } }); // a HookTransport
```

`opened` (`SourceOpened`) carries the area (`sql`), the driver (`tech`, its class), the name, how
it was configured (options or a config, its section and where each key came from), the resolved
options and whether `.native(...)` was given; `closed` (`SourceClosed`) carries how long the
connection was open. A field marked `@Secret()` in the driver's config (the password) goes out as
an HMAC digest with the hook's `digestKey`, and is left out without one; objects only code gives
are left out too. A transport sends them on `sql.opened` and `sql.closed`. Hooks never delay or
fail the connection; nothing is built while none is attached (sql-t93, sql-t94, sql-t344). The contract is in `docs/hooks.md`
of leyyo/common-mono.

A hook is attached at three levels:

| Level          | Call                                                            | Reaches                    |
| -------------- | --------------------------------------------------------------- | -------------------------- |
| every source   | `sourceHooks.hook(h, { override? })` of `@leyyo/core`           | every connection, any area |
| the SQL area   | `sqls.hook(h, { override? })`                                   | every SQL connection       |
| one connection | `SqlPostgres.create('reports').configure(...).hook(h).attach()` | that connection only       |

A connection without hooks of its own sends to the defaults (every source, then the area). A
connection with hooks of its own sends only to them; a default attached with `override: true`
takes its events anyway, and its own hooks are skipped then. `.hook(...)` may be called several
times on a setup, each call adding a hook. The precedence is in section 1.1 of `docs/hooks.md` of
leyyo/common-mono.

## For drivers and virtual layers

What the drivers and the layers of this repository share lives here, so each keeps only what is
its own:

- `SqlBase` gives drivers `fieldOf(e, field)` (a field of a library error) and
  `isNetworkCode(code)` (the socket codes of Node.js that mean a lost or refused connection);
  `SQL_ISOLATION_LEVELS` is the isolation levels as the SQL standard writes them.
- `isConstraintFailure(e)` of `SqlBase` tells a driver whether an error of its library maps to
  `SqlDuplicateError` or `SqlIntegrityError`, before it reads the constraint's name from the
  message.
- For a `SqlDuplicateError` the base asks the driver's `tableOf(e)` (the `table` field of the error
  by default) and `fieldsOf(e)` (none by default) and puts the declared fields of `.uniques(...)`
  over them; `nameOf(raw)` strips the quotes and the schema of a name in a message and refuses an
  expression. Never put a value of the key into the params.
- A virtual layer (`@leyyo/sql-knex`, `@leyyo/sql-kysely`) is built from the classes of
  `layer.ts`, with a `SqlLayerSpec`: its names in messages and the factories of its developer
  errors, each with the layer's own key (`leyyo.sql.knex.not-found`); the base writes the texts.
  `SqlLayerPool` is its pool, `SqlLayerTypeRegistry` its database types (`SqlLayerTypeEntry` and
  what the layer adds), `SqlLayerSetup` its setup (`.configure(type, options?)`, `.native(...)`,
  `.attach()`, with `attachGuard`) and `SqlLayerItemBase` the base of its items (the name, the
  type, `database`, `isOwned`, `resolve()` loads the driver at bootstrap, `close()`).
  `sqlLayerConnections.resolve(driver, ...)` shares an attached connection with the same
  parameters (all options but `eager`, which says when a connection opens, not where it goes),
  opening it then when it was left for its first statement (an optional one that cannot open is
  shared all the same and tried again by `connections`; the item's `assertUp()` fails with its
  `SqlUnavailableError` before the layer builds its client while it is down), or opens one of the
  layer's own (`{layer}-{name}`). An item attached after the layer's host resolved the others
  resolves as it is attached: `SqlLayerPool` calls its `resolve()` (single-flight) and the host's
  `ready` / `verify` hook waits for it through `pool.$leyyo.verifyLate(isLast)`, so a failure
  stops the start; after the start it is logged as an error (sql-t454, sql-t455). The host and the inject decorator stay in the layer's package: the lifecycle
  and the build read them from the class they are written on.
- A driver loads its library in `open(options)` with `await import(...)` (its types with
  `import type`) and re-exports it from its `/sdk` entry only, never from its main entry, so
  importing the driver loads no library (sql-t337, sql-t338). `static defaultEager` (`false` on `SqlBase`) says whether
  its connections open at bootstrap when neither their `eager` nor `SQL_EAGER` says; a memory
  driver that loads nothing sets `true`. A driver whose connections must open at start in some
  setups overrides `eagerOf(options)` (Oracle's thick mode). `static direction` (`mixed`) says what
  it does with its server, for `connections` of `@leyyo/core`.
- The connection fields of a driver's config (host, port, database, user, password, SSL, a file)
  are `@Sealed()` (`dsr.9.1`); the pool and the timeouts are not.

## Timeouts

Every default timeout is a generous ceiling that only stops a caller from waiting forever; it never
cuts normal work short, each is a field of the driver's options and config, and `0` turns it off
(`SQL_TIMEOUT_DEFAULTS` holds them, 2026-11-15; sql-t76, sql-t251):

| Field                      | Default | What it bounds                                                                                      |
| -------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `connectTimeoutMs`         | 10 s    | opening a connection                                                                                |
| `pool.acquireTimeoutMs`    | 15 s    | waiting for a free connection of the pool (all held: a leak, a long transaction); `SqlTimeoutError` |
| `statementTimeoutMs`       | 5 min   | one statement                                                                                       |
| `streamIdleTimeoutMs`      | 60 s    | a stream whose reader takes no row: it ends, gives its connection back, the next read throws        |
| `acquireTimeoutMs` (files) | 60 s    | a SQLite statement waiting for the one connection (`SqlFileOptions`)                                |
| `busyTimeoutMs` (SQLite)   | 5 s     | a SQLite statement waiting for the file's lock, on the thread; `0` never waits (`SqlSqliteOptions`) |

A busy pool is `SqlTimeoutError` (504), never `SqlUnavailableError`: it never marks an optional
connection down (sql-t87, sql-t252). A driver bounds a wait its library leaves open with `acquireWithin(...)` of
`SqlBase` (a connection that comes after the wait gave up goes back at once); `stream()` of
`SqlBase` ends a stream nobody reads (`streamIdleTimeoutOf(options)`, `streamIdleTimeoutMs` of the
options by default), for every driver.

<!-- lists:start -->

## Environment variables

| Key         | Type                 | Default    | Secret | Aliases |
| ----------- | -------------------- | ---------- | ------ | ------- |
| `SQL_EAGER` | boolean \| undefined | (optional) |        |         |

`SqlConfig` (`SQL_CONFIG`), for every SQL connection of the process; it wins over the same key of a
driver's config (`SQL_{DRIVER}_EAGER`) and over `.configure(...)`.

## Errors

The error classes the package defines.

| Error                    | Status | Extends                     | Message                                                                          |
| ------------------------ | ------ | --------------------------- | -------------------------------------------------------------------------------- |
| `SqlAuthenticationError` | 500    | `BaseError`                 | SQL database {{connection}} refused the credentials or a right ({{op}})          |
| `SqlDatabaseError`       | 500    | `BaseError`                 | SQL database {{connection}} failed ({{op}})                                      |
| `SqlDeadlockError`       | 409    | `ConflictError`             | SQL database {{connection}} stopped the statement for a deadlock ({{op}})        |
| `SqlDuplicateError`      | 409    | `ConflictError`             | SQL database {{connection}} rejected the statement: the key is taken ({{op}})    |
| `SqlIntegrityError`      | 422    | `UnprocessableContentError` | SQL database {{connection}} rejected the statement: a constraint failed ({{op}}) |
| `SqlQueryError`          | 500    | `BaseError`                 | SQL database {{connection}} could not run the statement ({{op}})                 |
| `SqlQuotaError`          | 429    | `TooManyRequestsError`      | SQL database {{connection}} refused the statement: a limit was reached ({{op}})  |
| `SqlRaisedError`         | 500    | `BaseError`                 | SQL database {{connection}} raised an error ({{op}})                             |
| `SqlTimeoutError`        | 504    | `GatewayTimeoutError`       | SQL database {{connection}} did not finish the statement in time ({{op}})        |
| `SqlUnavailableError`    | 503    | `ServiceUnavailableError`   | SQL database {{connection}} is unavailable ({{op}})                              |

Every mapped error carries `connection` (the connection's name), `driver` (`postgres`, `mysql`,
...) and `op` in its params; `isAmbiguous: true` when the statement may have been done anyway
(the connection broke while it ran, CockroachDB's `40003`), so a retry may write twice.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                | Message                                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `leyyo.sql.ambiguous-share`         | Several SQL connections have the parameters of this \<label>                                                                        |
| `leyyo.sql.duplicate-name`          | A SQL connection of this name is already attached                                                                                   |
| `leyyo.sql.eager-request`           | \<driver> (\<name>) opens a client per request and cannot open at start (\<given>)                                                  |
| `leyyo.sql.invalid-name`            | A SQL connection name is kebab-case / A \<spec.noun> name is kebab-case                                                             |
| `leyyo.sql.invalid-options`         | The SQL setting \<option> must be \<expected>                                                                                       |
| `leyyo.sql.missing-options`         | A SQL setup needs .configure(...) before .attach()                                                                                  |
| `leyyo.sql.no-transaction-native`   | \<tech> (\<name>) gives no native client of its open transaction                                                                    |
| `leyyo.sql.not-found`               | No SQL connection of this name                                                                                                      |
| `leyyo.sql.not-open`                | The native client exists once the connection is open                                                                                |
| `leyyo.sql.savepoint-outside`       | A savepoint of the SQL connection "\<name>" needs its open transaction                                                              |
| `leyyo.sql.transaction-ended`       | A statement of the SQL connection "\<name>" came after its savepoint ended / A statement ran after the transaction of \<name> ended |
| `leyyo.sql.transaction-refused`     | \<where> runs without a transaction of \<database>, and one is open                                                                 |
| `leyyo.sql.transaction-required`    | \<where> needs an open transaction of \<database>                                                                                   |
| `leyyo.sql.transactional-not-async` | @Transactional needs a method that returns a promise: \<where>                                                                      |
| `leyyo.sql.unsupported-scope`       | \<driver> (\<name>) does not run with the connection scope \<scope>                                                                 |
| `leyyo.sql.unsupported-transaction` | \<tech> (\<name>) has no \<what>                                                                                                    |
| `leyyo.sql.wrong-class`             | The SQL connection of this name is of another class                                                                                 |

## Literals

| Type                 | List                      | Values                                                                                  |
| -------------------- | ------------------------- | --------------------------------------------------------------------------------------- |
| `SqlConnectionScope` | `SqlConnectionScopeItems` | `process`, `request`                                                                    |
| `SqlIsolation`       | `SqlIsolationItems`       | `read-uncommitted`, `read-committed`, `repeatable-read`, `serializable`                 |
| `SqlPropagation`     | `SqlPropagationItems`     | `required`, `requires-new`, `supports`, `mandatory`, `never`, `not-supported`, `nested` |

<!-- lists:end -->
