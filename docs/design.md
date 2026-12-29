# leyyo/sql-mono design

Status: agreed, 2026-11-01; MySQL, MSSQL, Oracle and knex added 2026-11-07; knex `await` on MSSQL
and SQLite 2026-11-13. No open questions; the decisions are in section 11.

## 1. Goal and scope

Named connections to relational databases, set up the same way for every database and handed to
the application through DI. It is a thin layer, not a data access library:

- one setup chain per database, with the same Leyyo options for all of them,
- named connections, opened on their first statement (at bootstrap when eager, section 15) and
  closed at shutdown,
- one `execute` for plain statements, the driver's own client (`native`) for everything else,
- one set of error classes, mapped from every driver's errors.

Out of scope, for good or for now:

- **`process.env`.** No package reads it: a driver's settings come from `.configure(...)`, given
  as options or as the token of its config class (`SQL_{DRIVER}_*`, read through the config of
  `@leyyo/core`).
- **ORMs and repositories.** Not here. Knex is offered as a package on top of a connection
  (section 12), never inside a driver; migrations and seeds likewise (`@leyyo/sql-migrate`,
  section 13).

Out of the first scope and built since (see the README of `@leyyo/sql`): transactions
(`transaction` with an isolation level, read-only and retries after a deadlock; the work of a
connection inside it; `@Transactional`), `stream` and `batch`, `ping`, the metrics of the
statements (`sqlMetrics`) and the health check `sql-<name>` of every connection.

Only relational databases. Key-value and document stores (DynamoDB, ...) are in
leyyo/document-mono, wide-column stores (Cassandra, Bigtable, HBase) in leyyo/widecolumn-mono.

## 2. Not providers

Databases are not providers (`prv.6.1`): there may be several of a kind and each owns
connections. sql-mono follows the shape of leyyo/document-mono instead:

| document-mono   | sql-mono   | Role                                                                       |
| --------------- | ---------- | -------------------------------------------------------------------------- |
| `DocumentStore` | `SqlBase`  | abstract base of a connection; drivers extend it                           |
| `DocumentSetup` | `SqlSetup` | the setup chain, ending with `.attach()`                                   |
| `documents`     | `sqls`     | the pool of attached connections, by name                                  |
| `DocumentHost`  | `SqlHost`  | joins the lifecycle: opens the eager ones at bootstrap, closes at shutdown |

The setup keeps the rules of the provider chain where they fit (`prv.7`): a `create(name?)` per
driver, setup and running in two classes, each setup method called once, a setup attached once,
a setup left without `.attach()` is attached at the start, nothing attached on import. Since 2026-11-08 the drivers
follow the leyyo `dsr` rule (decision 7).

## 3. Packages

| Folder                | Package               | Type             | Library                                 |
| --------------------- | --------------------- | ---------------- | --------------------------------------- |
| `workspaces/base`     | `@leyyo/sql`          | `x-be-component` | none                                    |
| `workspaces/postgres` | `@leyyo/sql-postgres` | `x-be-component` | `pg`                                    |
| `workspaces/sqlite`   | `@leyyo/sql-sqlite`   | `x-be-component` | `node:sqlite` (built in, no dependency) |
| `workspaces/mysql`    | `@leyyo/sql-mysql`    | `x-be-component` | `mysql2`                                |
| `workspaces/mssql`    | `@leyyo/sql-mssql`    | `x-be-component` | `mssql` (tedious)                       |
| `workspaces/oracle`   | `@leyyo/sql-oracle`   | `x-be-component` | `oracledb` (thin, or thick on request)  |
| `workspaces/firebird` | `@leyyo/sql-firebird` | `x-be-component` | `node-firebird` (pure JavaScript)       |
| `workspaces/knex`     | `@leyyo/sql-knex`     | `x-be-component` | `knex` (section 12)                     |
| `workspaces/kysely`   | `@leyyo/sql-kysely`   | `x-be-component` | `kysely`                                |

- No `sql-types` and no `sql-contracts`: nothing is shared with front ends.
- `@leyyo/core` and `@leyyo/sql` are peer dependencies of every driver.
- A driver is the only package that installs its library, and re-exports it from its `/sdk` entry
  (`prv.3.2`; `pg` from `@leyyo/sql-postgres/sdk`), never from its main entry, so the application
  never adds `pg` to its own package.json and importing the driver loads no library.
- `@leyyo/sql` never imports a driver or a library.
- Drivers talk to the database library directly; knex is a package of its own on top of them.
- Inside the repository packages resolve to their source through the `@leyyo/sql-mono` condition.

## 4. Setup

```ts
const main = SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // SQL_POSTGRES_*

const reports = SqlPostgres.create('reports')
  .configure({ host, port, database, user, password, pool: { max: 20 } })
  // a server signed by a private CA is verified against that CA, never rejectUnauthorized: false
  .native({ ssl: { ca: readFileSync('/etc/ssl/certs/db-ca.pem', 'utf8') } })
  .attach();

const local = SqlSqlite.create('cache').configure({ file: './data/cache.db' }).attach();
```

- `create(name?)`: the name is kebab-case and unique among all SQL connections of the process, not
  only among those of one driver. Without a name it is `main`; `create()` and `create('main')` are
  the same name, and a second one is a `DeveloperError`.
- `.configure(value)`, required and once: the options (section 5), or the driver's config, given
  as its FQN (`SQL_POSTGRES_CONFIG`), the class or an arrow returning it. The config is read at
  bootstrap, after the config is loaded; the reference must name the driver's own config
  (`leyyo.core.config.wrong-config`). A connection named other than `main` reads
  `SQL_{DRIVER}_{NAME}_*` from a fork of the config that the setup makes for the name.
- `.native(options)`, optional and once: the library's own options as they are (pg's pool config,
  mysql2's pool options, mssql's config, `{ pool, client }` of oracledb, `node:sqlite`'s options);
  it holds what has no place in the options. Where both set the same thing, the options win and
  the driver warns at startup.
- `.attach()`: checks that `.configure(...)` was called, creates the connection, adds it to the
  pool and returns it. Nothing connects before bootstrap; then `SqlHost` opens the eager
  connections, and any other opens on its first statement (section 15).

## 5. Common options

```ts
interface SqlServerOptions {
  host: string;
  port?: number; // the driver's default port
  database: string;
  user: string;
  password?: string; // missing for a server without authentication
  pool?: { min?: number; max?: number; idleTimeoutMs?: number; acquireTimeoutMs?: number }; // acquire: 15 s
  connectTimeoutMs?: number; // 10 s
  statementTimeoutMs?: number; // 5 min
  streamIdleTimeoutMs?: number; // 60 s
  ssl?: boolean; // the details go to `.native(...)`
  connectionScope?: 'process' | 'request'; // 'process'; 'request' is reserved, every driver refuses it; also on SqlFileOptions
}

interface SqlFileOptions {
  file: string; // `:memory:` for an in-memory database
  isReadOnly?: boolean;
}
```

- Each driver has its options type (`SqlPostgresOptions`, ...): the server databases (PostgreSQL,
  MySQL, MSSQL, Oracle) take `SqlServerOptions`, SQLite `SqlFileOptions`, so a wrong field is a
  type error.
- Each driver has its config class, which implements its options: `SqlPostgresConfig` reads
  `SQL_POSTGRES_HOST`, `SQL_POSTGRES_POOL_MAX`, ... It is an on-demand section, so an application
  that gives options sets none of its keys. pg's own variables (`PGHOST`, `PGPORT`, `PGDATABASE`,
  `PGUSER`) are its aliases; secrets have none. The other libraries read no variables of their
  own. The packages never read `process.env` themselves.
- Oracle's `database` is the service name; an Easy Connect string or a TNS alias goes to
  `connectString` instead, and then `host` and `database` are not required.
- MSSQL's named instance (`instanceName`) and `trustServerCertificate` go to `.native(...)`;
  `ssl` sets `options.encrypt`.
- Transport (common-1660, 2026-12-02): every server driver reports its connection to
  `transportPolicy` of `@leyyo/core` at attach (or when its config is read): off loopback TLS is
  on by default with the certificate verified (PostgreSQL and MySQL `ssl`, MSSQL `encrypt`, Oracle
  `tcps://`), and plain or unverified TLS (`ssl: false`, `rejectUnauthorized: false`,
  `trustServerCertificate: true`, `ssl_server_dn_match=false`) is refused unless the connection
  has `insecure: { reason }` (`SQL_<DRIVER>_INSECURE_REASON`) or its host is in
  `TRANSPORT_TRUSTED_HOSTS`. Loopback is exempt. SQLite is a file.
- `connectionScope` (`docs/edge.md` E9 of leyyo/common-mono, sql-22, 2026-11-27) reserves the
  shape of a client per request for edge runtimes before 1.0, so an edge driver is added later
  without a breaking change. `process` is what every driver does today; a driver lists the scopes
  it runs in `connectionScopes` (a getter, as it is asked while the connection is built), and a
  scope it does not run is `leyyo.sql.unsupported-scope` at attach (options) or at the load
  (config), never ignored. A connection of the `request` scope never opens at start, whatever
  the driver's default: `eager: true`, `SQL_{DRIVER}_EAGER` or `SQL_EAGER=true` with it is
  `leyyo.sql.eager-request`. It is an option given in code: no driver config reads it from the
  environment, since it follows the runtime, not the deployment. Opening and closing a client per
  request waits for an edge driver (sql-24) and work after the answer of core (common-212);
  connecting on the first call is there (section 15).
- Oracle runs in oracledb's thin mode, with nothing to install. `libDir` switches it to thick mode
  on Oracle Instant Client, which servers before 12.1 and some features need; the other options of
  `initOracleClient` go to `.native({ client })`. The mode belongs to the process: once one
  connection loads the client every Oracle connection is thick, all name the same folder, and a
  client cannot be loaded after a thin connection opened.

## 6. DI and the pool

```ts
sqls.get(); // SqlBase named `main`; DeveloperError when missing
sqls.get('reports'); // SqlBase named `reports`
sqls.get(SqlPostgres, 'reports'); // typed: `native` is pg's Pool; DeveloperError when it is not a SqlPostgres
sqls.find('reports'); // or undefined
sqls.list();
```

- Services take a connection with `@InjectSql`, a lazy accessor decorator like the core's
  `@InjectLogger`: it reads the pool on the first access, so it works in any service whatever the
  order of setup and bootstrap.
  ```ts
  @Injectable()
  class ReportService {
    @InjectSql('reports')
    accessor db!: SqlBase;
    @InjectSql(SqlPostgres, 'reports')
    accessor pg!: SqlPostgres; // typed `native`
  }
  ```
  Without a name it is `main`. A missing connection, or one of another class, is a
  `DeveloperError` on that first access.
- `SqlHost` is `@Injectable` and joins the application when `@leyyo/sql` is imported: it reads the
  config of every connection at bootstrap, opens the eager ones then (all at once; a required one that fails stops the start), leaves the others for their first statement (section 15) and closes them at
  shutdown (one that fails to close does not keep the others open, and its error is logged as a warning; one that has not closed within `SQL_TIMEOUT_DEFAULTS.closeMs`, 8 s, below the 10 s core gives a shutdown hook, is named once in a warning and goes on closing in the background, 2026-11-16). No signal handlers of its own.
- `sqls.hook(hookOrTransport, { digestKey? })` attaches a `SqlHook` (`SourceHook` of
  `@leyyo/core`) or a transport: `connect()` sends `opened` once a connection is open, `close()`
  sends `closed` with how long it was open, after the work and unawaited (`docs/hooks.md` of
  leyyo/common-mono, section 2, 2026-11-08).

## 7. The connection

```ts
// N: the library's client, O: the options, C: the config (the options by default)
abstract class SqlBase<N = unknown, O extends object = object, C extends object = O> {
  readonly name: string;
  readonly tech: string; // 'postgres', 'sqlite', ...
  readonly native: N; // pg.Pool, mysql2 Pool, mssql ConnectionPool, oracledb Pool, DatabaseSync
  execute<R = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<SqlResult<R>>;
  mapError(e: unknown, op?: string): BaseError;
}

interface SqlResult<R> {
  rows: R[]; // empty for statements that return no rows
  affected: number; // rows inserted, updated or deleted; 0 for a select
}
```

- `native` is available once the connection is open (at bootstrap when it is eager, else after its
  first statement or `connect()`); reading it before is a `DeveloperError` (`leyyo.sql.not-open`).
  Leyyo's own code never depends on it.
- `execute` takes one statement and its parameters, takes a connection of the pool, runs it and
  gives the connection back. Its errors are mapped (section 8).
- **Parameters are written as the database writes them**: `$1` for PostgreSQL, `?` or `:name` for
  MySQL and SQLite, `@name` for MSSQL (an array binds `@p0`, `@p1`, ...), `:name` or `:1` for
  Oracle. `SqlParams` is an array for positional and an
  object for named parameters. No rewriting of SQL, so a statement copied from the database's own
  tools runs as it is.
- Oracle statements commit on their own (`autoCommit`); MSSQL counts a statement that returns a
  record set as a read (`affected` 0).
- Rows come back as the library gives them (column names as the database returns them, its own
  value types); only the envelope (`rows`, `affected`) is the same.
- Whatever `execute` does not cover (transactions, streams, prepared statements, bulk loads,
  `LISTEN`, ...) goes through `native`. Errors from `native` are the library's own; the
  application passes them to `mapError` when it wants the Leyyo classes.
- `activeNative()` gives the client that holds the open transaction of the running call (decided
  2026-12-19, sql-418): the driver's `begin` returns it as `native` of its `SqlNativeTransaction`,
  and the base keeps it per open transaction (a savepoint shares its transaction's). `undefined`
  outside a transaction; a developer error (`leyyo.sql.no-transaction-native`) inside one of a
  driver that gives none, since an adapter that fell back to the pool would leave the transaction
  silently. The base method answers `unknown`; each driver narrows it to its library's type. The
  caller runs statements on it and never ends the transaction or releases the client.

## 8. Errors

One class per kind (`err.1.2`), in `@leyyo/sql`, extending the base classes of `@leyyo/core`.
Each driver has a mapper from its library's errors to these classes; the original error is the
`cause`. No class carries a code (`err.1.1`): SQLSTATE, `errno` and the like stay inside the
`cause`.

| Class                    | Extends                     | When                                                                                                                                                                                                                  |
| ------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SqlUnavailableError`    | `ServiceUnavailableError`   | the server cannot be reached or the connection broke; the only class that marks a connection down                                                                                                                     |
| `SqlTimeoutError`        | `GatewayTimeoutError`       | one statement did not finish in time: the statement timeout, a lock or a busy file waited for too long; no free connection of the pool in time; a stream whose reader stopped                                         |
| `SqlQuotaError`          | `TooManyRequestsError`      | a limit of the server stopped the statement: too many connections, no memory, disk or other resource left for now (SQLSTATE class `53`, MySQL `1040`, `1203`, `1226`); the connection stays up (dsr.10.2, 2026-11-15) |
| `SqlAuthenticationError` | `BaseError`                 | the server refused the user or the password, or a right; a problem of the setup (500)                                                                                                                                 |
| `SqlDuplicateError`      | `ConflictError`             | a unique constraint or a primary key failed: the row is there already (409)                                                                                                                                           |
| `SqlIntegrityError`      | `UnprocessableContentError` | a foreign key, check or not-null constraint failed: the data breaks a rule of the schema (422)                                                                                                                        |
| `SqlDeadlockError`       | `ConflictError`             | a deadlock or a serialization failure; retrying may help                                                                                                                                                              |
| `SqlRaisedError`         | `BaseError`                 | the database code raised an error on purpose (`RAISE`, `SIGNAL`, `THROW`, `RAISE_APPLICATION_ERROR`); the message is the database's                                                                                   |
| `SqlQueryError`          | `BaseError`                 | the statement is wrong: syntax, unknown table or column, wrong types                                                                                                                                                  |
| `SqlDatabaseError`       | `BaseError`                 | any other failure of the database or its library                                                                                                                                                                      |

- Params (dsr.10.4): `connection` (the connection name), `driver` (the driver's technology:
  `postgres`, `mysql`, ...), `op` (`execute`, `connect`, `close` or what the caller
  gives `mapError`), for constraints `constraint` when the library tells it, and
  `isAmbiguous: true` when the statement may have been done anyway (`isAmbiguous(e)` of a driver:
  the connection broke while it ran), so a caller that retries knows it may write twice. Never the SQL
  parameters' values.
- Mistakes in the setup (a missing option, a name used twice, `native` before the open) are
  `DeveloperError`s with `leyyo.sql.*` keys, not these classes.
- A lost connection and a pool that is not ready are one class (`SqlUnavailableError`); a pool
  with no free connection in time is `SqlTimeoutError` (2026-11-15): the pool is busy, not the
  database down, so it never marks the connection down.
- Default timeouts (2026-11-15, the user): generous ceilings that only stop waiting forever and
  never cut normal work short, each configurable (a field with its unit) and `0` turns it off:
  connect 10 s, a free connection of the pool 15 s, a statement 5 min, a stream whose reader takes
  no row 60 s, a SQLite statement waiting for its one connection 60 s (`SQL_TIMEOUT_DEFAULTS`).
- The busy timeout of a SQLite file (2026-12-24, by proposal, scheduler-375; not by the user yet):
  `busyTimeoutMs` of `SqlSqliteOptions` (`SQL_SQLITE_BUSY_TIMEOUT_MS`), 5 s by default, passed as
  `timeout` of `node:sqlite`, whose own default is 0; `timeout` of `.native(...)` wins. 5 s is the
  default of better-sqlite3 (synchronous too), Python's sqlite3 and go-sqlite3. The wait blocks the
  event loop, so a lower default was weighed: a lock is normally held for milliseconds (4 processes
  with 300 inserts each: 1114 of 1200 failed with 0, none with 5 s, the longest wait 373 ms, in WAL
  mode 71 ms), so a low one only turns the rare long hold into an error sooner, and the README says how
  to lower it. In this one time setting `0` means "never wait", as in SQLite, not "no limit". It is
  a field of the driver and not of `SqlFileOptions`: it is SQLite's own. The driver sets no journal
  mode: WAL is persistent in the file and wrong on a network file system, so it is the application's.
- A SQLite transaction starts with `BEGIN IMMEDIATE` (2026-12-24, by proposal, common-2070; not by
  the user yet), a read-only one, or one of a read-only connection, with a plain `BEGIN`. SQLite never
  waits for the write lock after a read of the same transaction (another writer may have changed what
  it read), so with a plain `BEGIN` a read-then-write transaction failed at once while another process
  wrote, whatever `busyTimeoutMs`: 3 processes with 10 such transactions each lost 18 of 30, now none
  (sql-t466). The cost: transactions that only read and do not say so run one after another across
  processes; in one process they already did, on the one connection. An option for the mode was
  weighed and left out: `isReadOnly` says what the caller knows, and a deferred transaction that
  may write is the one that fails. Rails 8.0 starts them the same way (the adapter's
  `default_transaction_mode` is `:immediate`); Django keeps SQLite's default and advises `transaction_mode: IMMEDIATE` for
  transactions that should wait; better-sqlite3's default is a plain `BEGIN`, with
  `.immediate(...)` per transaction. Savepoints are not affected. The knex and Kysely instances on
  SQLite start theirs the same way (`readOnly` of knex, the access mode of Kysely; sql-t469,
  sql-t470).
- Two connections of one process on one SQLite file (2026-12-24, by proposal, common-2070): while one
  held a write transaction across an `await`, a write of the other froze the process for the whole
  busy timeout (5.2 to 5.4 s measured, no timer fired) and failed, since `node:sqlite` waits on the
  thread the first one needs. `sqliteWriters` (`src/sqlite-writers.ts`) keeps the open write
  transactions of the driver by the real path of the file (`DatabaseSync.location()`); while another
  connection holds one, a statement runs with a busy timeout of 0, so SQLite itself says whether it
  needs the lock (a read goes on), and a refused one is the developer error
  `leyyo.sql.sqlite.second-connection` naming both connections (2 ms, sql-t468). Waiting without
  blocking was weighed and left out: it is what one connection's queue does already. Not known to it:
  transactions on `native`, on a lease, of knex or Kysely, streams that write, and readers (outside
  WAL a commit waits for a reader of the same process, 5.2 s measured); the README says to use one
  connection per file.
- Two copies of SQLite in one process on one file (2026-12-24, by proposal, common-2070; not by the
  user yet) are refused as `leyyo.sql.sqlite.second-library`. Each copy keeps its own list of open
  files to work around POSIX locks, so it neither sees the locks of the other nor keeps them when it
  closes the file (section 2.3 of https://www.sqlite.org/howtocorrupt.html). Measured on macOS with
  `node:sqlite` 3.54.0, better-sqlite3 (3.53.2) and sqlite3 (3.52.0), every pair the same: the second
  copy got the write lock while the first held it, a read-only open and close of the second let
  another process write inside the first one's transaction (outside WAL; in WAL the lock did not hold
  at all), and 60 overlapping rounds of inserts left the file corrupt for 5 of 6 combinations of pair
  and journal mode, the sixth answering "database disk image is malformed"; `node:sqlite` twice only
  answered "database is locked". `sqliteFiles` (`src/sqlite-files.ts`, exported for
  the adapters of leyyo/orm-mono, which already have this driver as their peer, so nothing depends in
  a new direction) keeps the open files with the copy that opened them, by real path; an attached
  connection counts before it opens, since it opens on its first statement. No reason lifts the
  refusal (`prd.12.7`: a setup that corrupts data). Two that only read are the exception: with another
  process writing, the file stayed whole but 19 to 87 % of the transactions read half of a change, so
  outside development and test it needs `secondLibrary: { reason }` or
  `SQL_SQLITE_SECOND_LIBRARY_REASON` (`prd.12`). Linux was not measured.
- TCP keepalive is on for pg and mysql2 (tedious keeps it on itself). An MSSQL transaction whose
  rollback or commit mssql refuses while a statement of it runs (`EREQINPROG`) cancels the
  statement, waits for it and rolls back again, else closes the connection; it never stays
  checked out.
- A MySQL statement past its timeout (2026-11-16): mysql2 only gives up on it, the statement keeps
  running on the server. Its connection is destroyed (never given back to the pool), and
  `SqlMysql.killQuery(threadId)` sends `KILL CONNECTION` on a connection opened for it (the pool may be
  full), within `killTimeoutMs` (`SQL_MYSQL_KILL_TIMEOUT_MS`, 5 s by default, a tuning field;
  `0` sets no limit) for the connect and again for the statement. The caller never waits for it: it
  gets its `SqlTimeoutError` at once, and a kill that fails is only logged as a warning (a thread
  that already ended is no failure). knex and Kysely over the MySQL pool call it the same way, and
  so do the drivers built on `SqlMysql` (TiDB).
  Whose thread it is (2026-12-25): the connect attribute `leyyo_pool`, compared on the connection of
  the kill. Tried and dropped: the statement's time (MySQL starts it again at every step of a
  procedure), the client's port (NAT, Docker), `@@server_uuid` asked per connection (one more
  statement without a limit before the first one; it ends ProxySQL's multiplexing).
- A statement past its timeout in the other drivers (2026-11-16), checked live: PostgreSQL's limit
  is the session's `statement_timeout`, so the server cancels the statement itself (no client
  timer; a cursor's `FETCH` has the same limit). MSSQL's `requestTimeout` makes tedious cancel the
  request on the server (an attention), whose acknowledgement waits at most `cancelTimeoutMs`
  (`SQL_MSSQL_CANCEL_TIMEOUT_MS`, 5 s, tedious's `cancelTimeout`; `0` sets no limit) before the
  connection is closed; the rollback that cancels running statements uses the same bound. Oracle's
  `callTimeout` sends a break to the server (a PL/SQL sleep ignores it until it wakes). SQLite runs on the thread, so nothing runs on behind a
  caller and nothing can interrupt it (`node:sqlite` has no interrupt). knex and Kysely run on the
  same pools and connections, so they get the same behaviour.
- The time and size settings are range-checked (2026-11-16, `sqlLimits` of `@leyyo/sql`): a time
  (`*Ms`, also in `pool`) is a whole number of milliseconds from 0 (no limit; never wait for `busyTimeoutMs`) to 2147483647, the
  longest timer of Node.js (a longer one, `Infinity` or `NaN` fires at once); a size (`*Bytes`) and
  `pool.min` / `pool.max` whole numbers from 0, `min` at most `max`. Options in code are refused at
  `.attach()`, a config section at its load (`validate`), both with `leyyo.sql.invalid-options`.
- The socket codes that mean "the server cannot be reached" come from `networkErrors.codes` of
  `@leyyo/core` (2.0.3), the one table of leyyo (`SqlBase.isNetworkCode`).
- The mappers know the codes of PostgreSQL, MySQL, MSSQL, Oracle and Firebird.
- A busy server is never `SqlUnavailableError` (2026-11-15, dsr.10.1): PostgreSQL's class `53` and
  MySQL's `1040`, `1203` and `1226` are `SqlQuotaError`; MySQL's `1317` (a statement interrupted
  with a kill) is `SqlTimeoutError`.
- Oracle is mapped by its `ORA` numbers and by the `NJS` codes of oracledb (2026-11-15): oracledb
  rewrites the `DPI` codes of its thick client before the caller sees them (`DPI-1067` to `NJS-123`,
  `DPI-1080` to `NJS-500`, `DPI-1010` to `NJS-003`), so only the `NJS` codes are mapped: `NJS-123`
  and `NJS-040` are `SqlTimeoutError`; `NJS-003`, `NJS-500`, `NJS-501`, `NJS-503`, `NJS-510`,
  `NJS-511`, `NJS-521` and `NJS-530` are `SqlUnavailableError`.
- Firebird is mapped by its `gdscode` (2026-12-16): the first status code of node-firebird's error,
  with its `gdsparams`. A taken key (`335544665`, `335544349`) names the constraint and the table
  in its params and the columns in its message (`Problematic key value is ("NAME" = ...)`), so
  `tableOf` and `fieldsOf` read them; a statement cancelled by its timeout (`335544794`) and the
  queue timeout of node-firebird's pool are `SqlTimeoutError`.
- Firebird has no TLS (2026-12-16): its wire encryption is not authenticated, so the transport
  check counts a required one as `unverified` and an enabled one as `opportunistic`; a server off
  loopback needs `insecure` with a reason, or a trusted host. The login is SRP only unless
  `authPlugins` of `.native(...)` says otherwise: node-firebird's `Legacy_Auth` sends the DES hash
  of the password before any encryption, to whoever answers. node-firebird does not check the
  server's SRP proof, so a host posing as the server can guess the password offline from the
  client's proof; that is why the wire encryption is not counted as `verified`.

## 9. Tests

- `@leyyo/sql-testing` ships the shared suite every driver must pass (`sqlSuite`; a dev
  dependency next to Vitest): setup checks, the pool,
  `execute`, the error classes.
- SQLite runs it always (in memory). The others run it through their own config when its host is
  set (`SQL_POSTGRES_HOST`, `SQL_MYSQL_HOST`, `SQL_MSSQL_HOST`, `SQL_ORACLE_HOST`,
  `SQL_FIREBIRD_HOST`) and are skipped otherwise.

## 10. Phases

1. `@leyyo/sql`, `@leyyo/sql-postgres` and `@leyyo/sql-sqlite` together, so the base class is
   shaped by two databases that differ (a pooled server and an in-process file, `prv.4.1`).
2. `@leyyo/sql-mysql`, `@leyyo/sql-mssql`, `@leyyo/sql-oracle` and `@leyyo/sql-knex` (2026-11-07).
3. `@leyyo/sql-firebird` on node-firebird (2026-12-16): pure JavaScript, nothing to install, as
   oracledb's thin mode; `node-firebird-driver-native` needs fbclient on every machine.

## 11. Decisions

Taken on 2026-11-01:

1. **Injection form.** `@InjectSql(name?)` and `@InjectSql(Class, name?)`, lazy accessors over the
   pool (section 6); no token per name.
2. **Deadlock status.** `SqlDeadlockError` extends `ConflictError` (409).
3. **Authentication status.** `SqlAuthenticationError` extends `BaseError` (500), and a statement
   timeout is `SqlTimeoutError` (504) (2026-11-14): only `SqlUnavailableError` marks an optional
   connection down, so one refused right or one slow statement never takes it out.
4. **SQLite library.** `node:sqlite`, built in, no dependency. It is synchronous; `execute` stays
   async for the same signature as the other drivers.
5. **Oracle mode** (2026-11-07). Thin mode by default; `.instantClient({ libDir })` is optional and
   switches the process to thick mode.
6. **Knex** (2026-11-07). A package of its own, `@leyyo/sql-knex`, built on a connection of the
   pool (section 12).
7. **The `dsr` rule** (2026-11-08). The drivers are `SqlPostgres`, `SqlMysql`, `SqlMssql`,
   `SqlOracle`, `SqlSqlite` on `SqlBase<N, O, C>`; `.configure(options | config)` and
   `.native(...)` replace `.sql(...)` and the method per library (`.pg`, `.mysql`, `.mssql`,
   `.oracle`, `.instantClient`, `.sqlite`); each driver has its options type, its on-demand
   config class `SQL_{DRIVER}_*` and its FQN; the default name is `main`; `native` before the
   connection opens is `leyyo.sql.not-open`. Oracle's `connectString` and `libDir` are options.
8. **Knex as a virtual layer** (2026-11-08). `SqlKnex.create(name).configure(type, options?)`
   opens a connection of the type's driver itself, or shares an attached one with the same
   parameters; `.database(ref)` is gone. The driver's library options are not taken through the
   knex: an application that needs them attaches the driver itself and the knex shares it. Types
   are registered in `sqlKnexTypes`, so leyyo/newsql-mono adds its own.
9. **Knex `await` on MSSQL and SQLite** (2026-11-13). Knex cannot take an mssql or `node:sqlite`
   pool, so the knex runs on connections the SQL connection lends (`SqlKnexLeasePool`, tarn's
   shape as `connectionPool`): the tedious connections of the mssql pool (`acquire`, `release`),
   and the one SQLite database, held in the driver's own queue (`SqlSqlite.lease()`) through a
   knex client of our own over `node:sqlite` (knex's SQLite dialect, better-sqlite3's client with
   `_query` on `node:sqlite`). Every type now runs `await`, transactions and streams.
10. **Constraint classes** (2026-11-14). A failed constraint is two classes, since a different
    status is a different class (`err.1.2`): `SqlDuplicateError` (409) for a unique constraint, a
    primary key (and PostgreSQL's exclusion constraint, a row that overlaps one there), and
    `SqlIntegrityError` (422) for a foreign key, check or not-null constraint. `SqlConstraintError`
    is gone; every driver maps its codes to the two.
11. **Shared layer code** (2026-11-14, `mon.3.11`). The setup, the item base, the type registry
    and the pool of the virtual layers live in `layer.ts` of `@leyyo/sql`; knex and Kysely keep
    their library code, their entries, their spec (names and the factories of their developer
    errors, with literal keys) and their host and inject decorator, which the lifecycle and the
    build read from the class they are written on.
    Every package registers its guard with `import.meta.url`, so `attachGuard` refuses a
    connection, knex or Kysely instance created or attached by another package's code; the
    connections a layer builds for itself are created inside `sqlBuildScope` and are no attach.
12. **Sealed connection fields** (2026-11-14, `dsr.9.1`). The connection fields of the drivers'
    configs are `@Sealed()`; the pool and the timeouts are not.
13. **Open on the first statement** (2026-11-27, sql-23). A connection opens on its first
    statement unless it is eager, the drivers load their library with `await import(...)` when it
    opens, and each driver re-exports its library from its `/sdk` entry only (section 15).
14. **Firebird: a statement on its own, and schema changes at the same time** (2026-12-23,
    sql-450; taken by Claude). Firebird never waits for a change of its system tables: a schema
    statement run while another transaction changes the schema, also of another table (two
    `CREATE TABLE` of different tables), fails at once with `deadlock, update conflicts with
concurrent update`, in `WAIT` mode too. On a real Firebird 5 that failed a step of
    `@leyyo/sql-migrate` (`sql-t407`) whenever other schema changes ran in the database at that
    moment; the migrate lock itself (a row of the history the other run waits for) was never the
    cause. `SqlFirebird` now runs a statement outside a transaction in a transaction of its own
    (node-firebird's `query` of a connection leaves it open when the commit fails, on a pooled
    connection), rolls a failed statement or commit back, and runs a schema statement (`CREATE`,
    `RECREATE`, `ALTER`, `DROP`, `COMMENT ON`, `GRANT`, `REVOKE`) refused that way again, up to 4
    times after 20 to 160 ms: the refused statement changed nothing. Only there: a statement in a
    transaction, an `EXECUTE BLOCK` and every other statement fail once with `SqlDeadlockError`,
    as on the other databases (`retries` of a transaction is the caller's choice). Left as it is:
    the retry of the history's create in `@leyyo/sql-migrate`, which also covers the race between
    its count and its create.

## 12. Knex

```ts
const kx = SqlKnex.create()
  .configure('postgres')
  .native({ searchPath: ['app'] })
  .attach();

await kx.native('users').where({ id: 7 }); // PostgreSQL, MySQL, Oracle: on the connection's pool
await kx.execute(kx.native('users').where({ id: 7 }).update({ name: 'Ada' })); // every type
```

- Knex is a virtual layer over a database type (decision 8): `.configure(type, options?)` takes
  the type and its driver's options; without options the driver's config is read under the
  knex's name (`main` → `SQL_POSTGRES_*`, `cache` → `SQL_SQLITE_CACHE_*`). `.native(options)`
  takes knex's own config without `connection` and `pool`.
- At bootstrap `SqlKnexHost` loads the type's driver (an optional peer) and builds a connection
  with it through `SqlSetup.$leyyo.build()`, outside `sqls`; the knex opens it and closes it at
  shutdown. An attached connection of the same driver with the same parameters (deep-equal
  options, no `.native(...)`) is shared instead (`dsr.5.5`); two of them stop the start.
- The setup, the item base, the registry and the pool are the shared classes of `layer.ts` in
  `@leyyo/sql` (decision 11); Kysely is built on them the same way.
- The types are in a registry, `sqlKnexTypes`: the drivers of this repository are there from the
  start; another package registers its own (leyyo/newsql-mono's `cockroachdb`, `yugabytedb`,
  `tidb`) and adds their options to `SqlKnexTypes`. Each entry gives the knex client, whether knex
  runs on the connection's pool, the FQN of the driver's config and how to load the driver.
- Knexes have their own pool, `knexes.get(name)`, and `@InjectKnex(name?)`; names are kebab-case,
  `main` without one.
- `native` is created on first use, once the connection is open, and runs on the connection
  (knex's `connectionPool`), so `await`, transactions and streams work and the connections stay
  the connection's: knex never closes them. PostgreSQL, MySQL, Oracle (and the types registered as
  pooled) give their own pool; a type whose `native` is no pool knex takes gives one in `poolOf`
  of its entry (decision 9): MSSQL leases the tedious connections of its mssql pool, SQLite holds
  its one database in the driver's queue (`SqlSqlite.lease()`), with a knex client over
  `node:sqlite`. A type registered with `isPooled: false` only builds queries.
- `execute(query)` runs a query, a raw statement or a schema change on every type through the
  connection's `execute`, in the database's own placeholders, with the error classes of section 8.
  Errors of `await kx.native(...)` are the library's; `kx.database.mapError(e)` maps them.

## 13. Migrations and seeds (`@leyyo/sql-migrate`, decided 2026-11-18, the user)

Versioned schema and data changes of a connection, Flyway's model, in a package of their own on
top of the connections (`workspaces/migrate`), never inside a driver.

- **Steps.** SQL files in the application's assets, by driver type and connection name, so a
  project with PostgreSQL and MySQL keeps them apart:
  `src/assets/migrations/{tech}/{connection}/V{version}__{name}.sql`
  (`migrations/postgres/main/V001__create_orders.sql`). TS steps are defined in code:
  `migrations.define({ connection: 'main', version: 2, name: 'fill-totals', up: (db) => ... })`.
  Both kinds run in one order, by version; a version given twice is a developer error.
- **Forward only.** No down steps; a mistake is fixed by a new step.
- **What Flyway's model leaves out (written down 2026-12-29).** The steps are SQL against
  `@leyyo/sql`, which has no model of the tables (ORMs are not here, see the scope above), so there
  is nothing to compare a database with. Three things follow, each a decision, and each something
  TypeORM under NestJS has (`migration:generate`, `migration:generate --check`,
  `migration:revert`; the `migration` topic of leyyo/vs-nest-mono measures them):
  - **No generator.** Every step is written by hand; `leyyo generate migration` only names the
    next file of the connection. A team coming from TypeORM loses the generated first draft.
  - **No drift check.** Nothing fails a CI job because the code and the schema differ. What is
    checked is the history: a SQL file changed after it ran is a developer error, `--dry-run`
    lists the pending steps, and the check at start warns when the history is ahead of the code.
    A statement changed without its step is found by the first call that runs it.
  - **No going back.** No `down` and no task that reverts; the team writes a new step that
    fixes forward, reviewed and run in every environment like any other. Where the database rolls
    back DDL, a failing step leaves nothing behind (Transactions, below).
- **History.** A table `leyyo_migrations` on each connection: version, name, kind (`migration` or
  `seed`), checksum (SHA-256 of a SQL file), applied at, duration. A SQL file whose checksum
  changed after it ran is a developer error (Flyway's validate); a step in the history that no
  longer exists is a warning.
- **Transactions.** Each step runs in a transaction where the database can roll back its DDL
  (PostgreSQL, SQL Server, SQLite); MySQL and Oracle commit DDL on their own, which the docs say.
- **One pod.** When several pods start together, one runs the steps and the others wait: the
  database's own lock, held while the steps run (PostgreSQL advisory lock, MySQL `GET_LOCK`,
  SQL Server `sp_getapplock`, Oracle a table lock on `leyyo_migrations`, SQLite `BEGIN
IMMEDIATE`, with which its transactions start since 2026-12-24: before, the run read the history
  before it took the lock, so 3 of 4 processes failed at once when it existed, sql-t467). Not a general lock API (none is needed elsewhere, 2026-11-15).
- **Running.** `leyyo run sql.migrate` and its shortcut `leyyo migrate`, which select
  connections by driver type and name: `leyyo migrate --mysql reports` (the MySQL connection
  `reports`), `leyyo migrate --mysql` (its connection `main`, the default name), `leyyo migrate`
  (all of them); a type or a name that is not attached is a developer error. Without an area the
  command is `sql`'s; other areas are named first (`leyyo migrate document --mongodb`). At start only when
  asked: `SQL_MIGRATE_ON_START` (off by default), which `leyyo start --migrate` sets; it runs all.
  The steps run at bootstrap, before anything serves.
- **Seeds.** The starting data of an environment, next to the migrations:
  `src/assets/seeds/{tech}/{connection}/{environment}/S{version}__{name}.sql` and
  `seeds.define({ connection, environments, version, name, run })`, in the same history
  (kind `seed`), once each, after the migrations; `leyyo run sql.seed` / `leyyo seed` with the
  same selection, and `SQL_SEED_ON_START` (`leyyo start --seed`). The environment is `DEPLOY_ENV`.
- **Seeds of entity tables** go through leyyo/entity-mono's repository, never a SQL file: an
  `INSERT` would skip the system fields (`_revision`, the times, isolation, the schema version),
  the cache invalidation (an insert clears the negative cache, g:cas.1.4) and the outbox events.
  Such a seed is a TS step that injects the repository and upserts records with fixed ids; SQL
  seed files are for plain tables only (the user, 2026-11-18). TS seeds run once the container
  and every connection are up, at the end of bootstrap, before anything serves; the package never
  depends on entity-mono.
- **Factories** of test records live in leyyo/test-mono (`defineFactory`), not here.

## 14. The statement log (decided 2026-11-27, sql-281)

- What a connection sends is seen in a `debug` line per statement, of the logger
  `leyyo.sql.SqlStatements` (`src/statement-log.ts`): the connection, the text, the parameters, how
  it ended, the rows and the duration. A statement hook beside `opened` and `closed` was weighed and
  left out: hooks carry metadata, never measurements or values of the work (`docs/hooks.md` of
  leyyo/common-mono), and a line per statement is what a log is for.
- One copy: the base writes the line where it counts the statement for `sqlMetrics` (`_ended` of
  `SqlBase`), so every driver, NewSQL ones too, logs without code of its own. The parameters are
  masked by the logger (the PII keys, the known personal data), never by the package.
- Cheap when nobody reads it: the level of the logger is asked once per statement, and nothing is
  built while it is off. A level per logger (`LOG_LEVELS_RULES`) turns on only these lines.
- A `batch` writes the number of its sets, never their values; an error writes its class, never
  its message, which may hold values.

## 15. When a connection opens (decided 2026-11-27, sql-23)

- `SqlHost` reads and checks the config of every attached connection at bootstrap, so a missing or
  wrong key stops the start whether the connection opens then or not. It registers each with
  `connections` of `@leyyo/core` (`ConnectionSpec`: `open`, `probe`, `unavailable`, `direction`,
  `isEager`) and starts them: an eager connection opens at bootstrap, any other is idle until its
  first `execute`, `transaction`, `stream` or `batch`, which opens it through
  `connection.ensureOpen()` (concurrent first statements share one open). The health check of an
  idle connection is `UP` without a ping, and the ping never opens it.
- Which connection is eager: `SQL_EAGER` (`SqlConfig`, `SQL_CONFIG`, for every connection) wins;
  else the connection's own `eager` (option, or `SQL_{DRIVER}_EAGER`, `SQL_{DRIVER}_{NAME}_EAGER`
  for a named one); else the driver's `eagerOf(options)`, which is `static defaultEager` (`false`
  on `SqlBase`, `true` for a memory driver that opens nothing real). `$leyyo.isEager()` gives the
  result once the config is loaded.
- Oracle overrides `eagerOf`: a connection in thick mode (`libDir`) is eager unless its `eager`
  says otherwise. Instant Client is loaded once per process and never after a thin connection
  opened, so it is loaded at start, before a thin connection opens on its first statement.
- A driver loads its library in `open(options)` with `await import(...)` (types with
  `import type`) and re-exports it only from `@leyyo/sql-{driver}/sdk`; the main entry no longer
  exports `pg`, `mysql`, `mssql` or `oracledb` (breaking). A process whose connection never opens
  never loads the library.
- A first open that fails fails that statement: a required connection tries again on its next
  statement, an optional one is marked down and reopened in the background, as at bootstrap.
- `eager` is not a connection parameter (`dsr.5.5`): knex and Kysely share an attached connection
  that differs only in it, and open a shared connection left for its first statement at their own
  start, after `SqlHost`, through `connections`. The migrations and seeds of
  `@leyyo/sql-migrate` that run at start open only the connections they have steps for.
- A connection attached after `SqlHost.connect` ran (decided 2026-12-23, record-39, the agent's
  own decision): the host opens what is attached late, instead of the application declaring
  `before: [SqlHost]` on its hook (which works, and stays allowed). The pool tells the host of
  every attach through the pool's own watch, `sqls.$leyyo.watch` (`createAttachWatch` of
  `@leyyo/core` 2.0.269; since 2026-12-23 it replaces the package's own copy of the watch, the
  host's list of late starts and its "still starting" flag, with no change of behaviour; the host
  watches from the moment it took its list until its shutdown hook). The host registers
  the connection with `connections` in the attach itself, so its first statement opens it
  (`ensureOpen`, one shared open) whichever hook uses it first, and gives it its health check;
  reading its config and `connections.start` (the open of an eager one) run in the background.
  `SqlHost.connectLate`, a hook of `ready` and of `verify` (after every ready hook), waits for
  them and throws the first failure, so a wrong config or an eager required connection that cannot
  open fails the start with its own error, never silently. After `verify` nothing waits: the
  failure is logged as an error (`A SQL connection attached after the start failed`) and the
  statement fails with it. The shutdown hook closes every attached connection, late ones
  included, and ends the watch: one attached after it is not opened. Why not at the end of
  bootstrap: the lifecycle of `@leyyo/core` has no such point for a host (`lifecycle.defer` is
  waited for only after the ready hooks, and belongs to the global lifecycle, not to the one a
  test makes), and open-on-use makes the order of the hooks irrelevant. Not covered: a host that
  is itself first loaded inside a hook (a plain `import('@leyyo/sql-postgres')` with no static
  import of `@leyyo/sql` anywhere) has no bootstrap hook in that start, so nothing watches; core
  warns `leyyo.core.class.late.linked`.
- A Kysely or knex instance attached after `SqlKyselyHost` / `SqlKnexHost` resolved the others
  (decided by proposal 2026-12-23, by the session that works the todo, not by the user yet;
  record-39): it resolves as it is attached, the way a late connection is opened. `SqlLayerPool`
  (`layer.ts`) watches the watch of its own data-source pool (`_pool.$leyyo.watch` of
  `@leyyo/core`, since 2026-12-23 instead of `onAdd` and its own late list) from `_verify` until
  `_close`: `_startLate` calls the item's `resolve()` at once; `verifyLate`, called by the hosts'
  `resolveLate` (a hook of `ready` and of `verify`), waits for the late resolves and throws the
  first failure, so a missing driver, `ambiguous-share`, a wrong config or a connection that
  cannot open stops the start as at bootstrap. After `verify` nothing waits: the failure is logged
  as an error (`An item of a layer attached after the start failed to resolve`) and the item keeps
  failing with `not-resolved`; `resolve()` may be called again. `SqlLayerItemBase.resolve()` is
  single-flight now (the host, the late path and the application's own `await item.resolve()`
  share one open). The order against the SQL connection it shares:
  - connection first (attached before the start, or late at any earlier moment), layer after it:
    shared. A late connection is registered with `connections` in its attach, so the layer opens
    it through `ensureOpen` like one of bootstrap.
  - layer first, the connection right after it in the same run of code (no `await` between):
    shared; the resolve reads `sqls` only after the driver's `import()`.
  - layer first, the connection in a later hook or tick: the layer has opened a connection of its
    own (`{layer}-{name}`) by then and keeps it; nothing re-points it, because its client (the
    Kysely or knex instance, open transactions) is built on that connection. Attach the connection
    first. Known limit, kept on purpose.
    Not resolved inside the attaching hook: the resolve is asynchronous (the driver loads), so code
    that attaches a layer and uses it in the same hook awaits `item.resolve()` itself; from the next
    stage on it is resolved. No other layer in this repository has the shape: only
    `@leyyo/sql-knex` and `@leyyo/sql-kysely` are built on `SqlLayerPool`.
- A connection attached while the application runs is warned of (decided 2026-12-23 by proposal, by
  the session that works the todo, not by the user yet; record-39, its first sub-item; the same in
  the three migrate hosts). It still gets no steps by itself, as decided before; what changed is
  that it is no longer silent: the host's `createStartRuns` (`@leyyo/migrate`; from `SqlMigrateHost.migrate`, not
  in a task) observes the pool's watch (`observe` of `AttachWatch`, `@leyyo/core` 2.0.270:
  told after `SqlHost` took the connection, cannot refuse or break the attach), and once
  `SqlMigrateHost.finish` ran the last pass, an attach logs the developer warning
  `leyyo.sql.migrate.late.source` (`skipped`, `hint`, `fix`), once per name. Not a warning when
  neither `SQL_MIGRATE_ON_START` nor `SQL_SEED_ON_START` is on: the check of the history alone
  (`SQL_MIGRATE_SHOULD_CHECK`, on by default) would make every application that attaches at runtime
  warn, for a step that only warns itself. No counts of pending steps: they need the history, so an
  open connection, and the warning opens nothing. `SqlHost`'s `unwatch()` at shutdown ends the
  observer, so nothing is said after the stop. The floor of `@leyyo/core` in the migrate package is 2.0.270 for it. Test id sql-t460 is of the sql block: one run of ids (sql-t457 …
  sql-t462) was reserved for the tests of this work in every repository.
- A connection attached after `SqlMigrateHost.migrate` ran (decided by proposal 2026-12-23, by
  the session that works the todo, not by the user yet; record-39). Before, it got no migrations
  in that start, and when it was attached inside a bootstrap hook it still got its seeds (the seed
  hook runs last and reads `sqls.list()`), on a schema that was never migrated. Now
  `createStartRuns` of `@leyyo/migrate` (a copy of its own until 2026-12-24) remembers which connections
  had their pass and runs the rest in the next one, migrations always before seeds:
  `SqlSeedHost.seed` (end of bootstrap) first migrates (or checks) what was attached since, so
  everything attached inside a bootstrap hook is migrated and seeded before the ready stage;
  `SqlMigrateHost.finish` (`@OnVerify`) does the same for what a
  ready hook attached, before the application counts as running. A failing step stops the start
  in each of them, as at bootstrap. The host needs no watch: it compares `sqls.list()` with what
  it ran. Chosen over refusing a late connection by a developer error: attaching inside a hook is
  an allowed setup since the hosts open it (above), and a refusal would make importing
  `@leyyo/sql-migrate` forbid it. While the application runs nothing runs by itself: a schema
  change in a serving process has no start to fail and nobody waiting for it, so its failure
  could only be logged while requests already use the connection; the application that attaches
  at runtime (a tenant's database) calls `sqlMigrate.migrate(['--<tech>', name])` and
  `sqlMigrate.seed(...)` itself and handles the error. `@leyyo/document-migrate` and
  `@leyyo/search-migrate` do the same.
