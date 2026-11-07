# leyyo/sql-mono design

Status: agreed, 2026-11-01; MySQL, MSSQL, Oracle and knex added 2026-11-07. No open questions; the
decisions are in section 11.

## 1. Goal and scope

Named connections to relational databases, set up the same way for every database and handed to
the application through DI. It is a thin layer, not a data access library:

- one setup chain per database, with the same Leyyo options for all of them,
- named connections, opened at bootstrap and closed at shutdown,
- one `execute` for plain statements, the driver's own client (`native`) for everything else,
- one set of error classes, mapped from every driver's errors.

Out of scope, for good or for now:

- **Environment variables.** The application reads its config and passes the values; no package
  reads `process.env`.
- **ORMs, migrations, repositories.** samet-it/db-mono has them; this does not. Knex is offered as
  a package on top of a connection (section 12), never inside a driver.
- **Transactions, streams, batches.** The application uses `native` (see `todo.md`).
- **Metrics, health endpoints, ping loops.**

Only relational databases. Wide-column and key-value stores (DynamoDB, Cassandra, Bigtable, ...)
are planned in leyyo/document-mono.

## 2. Not providers

Databases are not providers (`prv.6.1`): there may be several of a kind and each owns
connections. sql-mono follows the shape of leyyo/document-mono instead:

| document-mono   | sql-mono      | Role                                                        |
| --------------- | ------------- | ----------------------------------------------------------- |
| `DocumentStore` | `SqlDatabase` | abstract base of a connection; drivers extend it            |
| `DocumentSetup` | `SqlSetup`    | the setup chain, ending with `.attach()`                    |
| `documents`     | `sqls`        | the pool of attached connections, by name                   |
| `DocumentHost`  | `SqlHost`     | joins the lifecycle: opens at bootstrap, closes at shutdown |

The setup keeps the rules of the provider chain where they fit (`prv.7`): a `create(name?)` per
driver, setup and running in two classes, each setup method called once, a setup attached once,
a setup never attached stops the start, nothing attached on import.

## 3. Packages

| Folder                | Package               | Type             | Library                                 |
| --------------------- | --------------------- | ---------------- | --------------------------------------- |
| `workspaces/base`     | `@leyyo/sql`          | `x-be-component` | none                                    |
| `workspaces/postgres` | `@leyyo/sql-postgres` | `x-be-component` | `pg`                                    |
| `workspaces/sqlite`   | `@leyyo/sql-sqlite`   | `x-be-component` | `node:sqlite` (built in, no dependency) |
| `workspaces/mysql`    | `@leyyo/sql-mysql`    | `x-be-component` | `mysql2`                                |
| `workspaces/mssql`    | `@leyyo/sql-mssql`    | `x-be-component` | `mssql` (tedious)                       |
| `workspaces/oracle`   | `@leyyo/sql-oracle`   | `x-be-component` | `oracledb` (thin, or thick on request)  |
| `workspaces/knex`     | `@leyyo/sql-knex`     | `x-be-component` | `knex` (section 12)                     |

- No `sql-types` and no `sql-contracts`: nothing is shared with front ends.
- `@leyyo/core` and `@leyyo/sql` are peer dependencies of every driver.
- A driver is the only package that installs its library, and re-exports it (`prv.3.2`), so the
  application never adds `pg` to its own package.json.
- `@leyyo/sql` never imports a driver or a library.
- Drivers talk to the database library directly; knex is a package of its own on top of them.
- Inside the repository packages resolve to their source through the `@leyyo/sql-mono` condition.

## 4. Setup

```ts
const main = PostgresDatabase.create()
  .sql({ host, port, database, user, password, pool: { max: 20 } })
  .pg({ ssl: { rejectUnauthorized: false } })
  .attach();

const reports = PostgresDatabase.create('reports').sql({ ... }).attach();

const local = SqliteDatabase.create('cache').sql({ file: './data/cache.db' }).attach();
```

- `create(name?)`: the name is kebab-case and unique among all SQL connections of the process, not
  only among those of one driver. Without a name it is `default`; a second one without a name is a
  `DeveloperError`.
- `.sql(options)`: the Leyyo options, defined on `SqlSetup`, the same type for every server
  database (section 5).
- The driver method takes the library's own options as they are (`.pg(...)`, `.mysql(...)`,
  `.mssql(...)`, `.oracle(...)`); it holds what has no place in the common options. Where both set
  the same thing, the common options win and the driver warns at startup.
- `.attach()`: checks the required options, creates the connection, adds it to the pool and
  returns it. The pool is opened by `SqlHost` at bootstrap; nothing connects before.

## 5. Common options

```ts
interface SqlServerOptions {
  host: string;
  port?: number; // the driver's default port
  database: string;
  user: string;
  password: string;
  pool?: { min?: number; max?: number; idleTimeoutMs?: number };
  connectTimeoutMs?: number;
  statementTimeoutMs?: number;
  ssl?: boolean; // the details go to the driver method
}

interface SqlFileOptions {
  file: string; // `:memory:` for an in-memory database
  isReadOnly?: boolean;
}
```

- Server databases (PostgreSQL, MySQL, MSSQL, Oracle) take `SqlServerOptions`; SQLite takes
  `SqlFileOptions`. Each driver's setup narrows `.sql()` to its own one, so a wrong field is a type
  error.
- Oracle's `database` is the service name; an Easy Connect string or a TNS alias goes to
  `.oracle({ connectString })` instead, and then `host` and `database` are not required.
- MSSQL's named instance (`instanceName`) and `trustServerCertificate` go to `.mssql(...)`;
  `ssl` sets `options.encrypt`.
- Oracle runs in oracledb's thin mode, with nothing to install. `.instantClient({ libDir })` switches
  it to thick mode on Oracle Instant Client, which servers before 12.1 and some features need. The
  mode belongs to the process: once one connection loads the client every Oracle connection is
  thick, all name the same folder, and a client cannot be loaded after a thin connection opened.
- Values come from the application's config; the packages read no environment variables.

## 6. DI and the pool

```ts
sqls.get(); // SqlDatabase named `default`; DeveloperError when missing
sqls.get('reports'); // SqlDatabase named `reports`
sqls.get(PostgresDatabase, 'reports'); // typed: `native` is pg's Pool; DeveloperError when it is not a PostgresDatabase
sqls.find('reports'); // or undefined
sqls.list();
```

- Services take a connection with `@InjectSql`, a lazy accessor decorator like the core's
  `@InjectLogger`: it reads the pool on the first access, so it works in any service whatever the
  order of setup and bootstrap.
  ```ts
  @Injectable()
  class ReportService {
    @InjectSql('reports') accessor db!: SqlDatabase;
    @InjectSql(PostgresDatabase, 'reports') accessor pg!: PostgresDatabase; // typed `native`
  }
  ```
  Without a name it is `default`. A missing connection, or one of another class, is a
  `DeveloperError` on that first access.
- `SqlHost` is `@Injectable` and joins the application when `@leyyo/sql` is imported: it opens
  every connection at bootstrap (all at once; one that fails stops the start) and closes them at
  shutdown (one that fails to close does not keep the others open). No signal handlers of its own.

## 7. The connection

```ts
abstract class SqlDatabase<N = unknown> {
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

- `native` is available after bootstrap; reading it before is a `DeveloperError`. Leyyo's own code
  never depends on it.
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

## 8. Errors

One class per kind (`err.1.2`), in `@leyyo/sql`, extending the base classes of `@leyyo/core`.
Each driver has a mapper from its library's errors to these classes; the original error is the
`cause`. No class carries a code (`err.1.1`): SQLSTATE, `errno` and the like stay inside the
`cause`.

| Class                    | Extends                   | When                                                                                                                                |
| ------------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `SqlUnavailableError`    | `ServiceUnavailableError` | the server cannot be reached, the connection broke, the pool had no free connection in time, the statement timed out                |
| `SqlAuthenticationError` | `ServiceUnavailableError` | the server refused the user or the password                                                                                         |
| `SqlConstraintError`     | `ConflictError`           | a unique, foreign key, not-null or check constraint failed                                                                          |
| `SqlDeadlockError`       | `ConflictError`           | a deadlock or a serialization failure; retrying may help                                                                            |
| `SqlRaisedError`         | `BaseError`               | the database code raised an error on purpose (`RAISE`, `SIGNAL`, `THROW`, `RAISE_APPLICATION_ERROR`); the message is the database's |
| `SqlQueryError`          | `BaseError`               | the statement is wrong: syntax, unknown table or column, wrong types                                                                |
| `SqlDatabaseError`       | `BaseError`               | any other failure of the database or its library                                                                                    |

- Params: `database` (the connection name), `op` (`execute`, `connect`, `close` or what the caller
  gives `mapError`), and for constraints `constraint` when the library tells it. Never the SQL
  parameters' values.
- Mistakes in the setup (a missing option, a name used twice, `native` before bootstrap) are
  `DeveloperError`s with `leyyo.sql.*` keys, not these classes.
- Compared with samet-it/db-mono: `DbConnectionError`, `DbTimeoutError` and `DbNotReadyError` are
  one class (`SqlUnavailableError`); `DbNotFoundError` and `DbTooManyRowsError` belong to its
  helper methods, which this has none of; `DbTransactionError` waits for transactions.
- The mappers start from db-mono's (`*-error.mapper.ts`), which already know the codes of
  PostgreSQL, MySQL, MSSQL and Oracle.

## 9. Tests

- `@leyyo/sql/testing` ships the shared suite every driver must pass: setup checks, the pool,
  `execute`, the error classes.
- SQLite runs it always (in memory). The others run it when their URL is set
  (`POSTGRES_URL`, `MYSQL_URL`, `MSSQL_URL`, `ORACLE_URL`) and are skipped otherwise; only the
  tests read the environment.

## 10. Phases

1. `@leyyo/sql`, `@leyyo/sql-postgres` and `@leyyo/sql-sqlite` together, so the base class is
   shaped by two databases that differ (a pooled server and an in-process file, `prv.4.1`).
2. `@leyyo/sql-mysql`, `@leyyo/sql-mssql`, `@leyyo/sql-oracle` and `@leyyo/sql-knex` (2026-11-07).

## 11. Decisions

Taken on 2026-11-01:

1. **Injection form.** `@InjectSql(name?)` and `@InjectSql(Class, name?)`, lazy accessors over the
   pool (section 6); no token per name.
2. **Deadlock status.** `SqlDeadlockError` extends `ConflictError` (409).
3. **Authentication status.** `SqlAuthenticationError` extends `ServiceUnavailableError` (503).
4. **SQLite library.** `node:sqlite`, built in, no dependency. It is synchronous; `execute` stays
   async for the same signature as the other drivers.
5. **Oracle mode** (2026-11-07). Thin mode by default; `.instantClient({ libDir })` is optional and
   switches the process to thick mode.
6. **Knex** (2026-11-07). A package of its own, `@leyyo/sql-knex`, built on a connection of the
   pool (section 12).

## 12. Knex

```ts
const kx = SqlKnex.create()
  .database('main')
  .knex({ searchPath: ['app'] })
  .attach();

await kx.native('users').where({ id: 7 }); // PostgreSQL, MySQL, Oracle: on the connection's pool
await kx.execute(kx.native('users').where({ id: 7 }).update({ name: 'Ada' })); // every driver
```

- `.database(ref)` takes the connection as its name in `sqls`, a DI token or the connection itself
  (`prv.6.3`); it is resolved at bootstrap by `SqlKnexHost`, so the order of setup does not
  matter. A missing one stops the start.
- `.knex(options)` takes knex's own config without `connection` and `pool`; the client follows the
  connection's `tech` (`pg`, `mysql2`, `mssql`, `oracledb`, `better-sqlite3`) unless it is given.
  The drivers of leyyo/newsql-mono have their own `tech` and are known too: `cockroachdb` takes
  knex's `cockroachdb` client, `yugabytedb` the `pg` client and `tidb` the `mysql2` client. Another
  driver with a `tech` of its own needs `.knex({ client })`, and knex then only builds queries.
- Knexes have their own pool, `knexes.get(name)`, and `@InjectKnex(name?)`; names are kebab-case,
  `default` without one.
- `native` is created on first use, once the connection is open. On PostgreSQL, MySQL and Oracle,
  and on CockroachDB, YugabyteDB and TiDB (subclasses of the PostgreSQL and MySQL drivers, whose
  `native` is the same pg or mysql2 pool), it runs on the connection's own pool (knex's `connectionPool`), so `await`, transactions and
  streams work and the pool stays the connection's: knex never closes it. On MSSQL and SQLite knex
  cannot take the pool and only builds queries.
- `execute(query)` runs a query, a raw statement or a schema change on every driver through the
  connection's `execute`, in the database's own placeholders, with the error classes of section 8.
  Errors of `await kx.native(...)` are the library's; `kx.database.mapError(e)` maps them.
