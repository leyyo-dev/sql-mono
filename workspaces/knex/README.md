<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██       ░██
                    ░██       ░██
 ░███████  ░████████░██       ░██    ░██░████████  ░███████░██    ░██
░██       ░██    ░██░██░██████░██   ░██ ░██    ░██░██    ░██░██  ░██
 ░███████ ░██    ░██░██       ░███████  ░██    ░██░█████████ ░█████
       ░██░██   ░███░██       ░██   ░██ ░██    ░██░██       ░██  ░██
 ░███████  ░█████░██░██       ░██    ░██░██    ░██ ░███████░██    ░██
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 query-builder
🟩 knex
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/sql-knex

Knex on a SQL database of a type: `postgres`, `mysql`, `mssql`, `oracle`, `sqlite`, and the types
other packages register. Applications import `knex` from the `/sdk` entry (`import { knex } from '@leyyo/sql-knex/sdk'`),
never from the main entry, and never install it themselves (sql-t345);
they install the driver of the type they use (`@leyyo/sql-postgres`, ...), an optional peer of this
package, loaded at bootstrap.

```ts
import { InjectKnex, SqlKnex } from '@leyyo/sql-knex';

SqlKnex.configure('postgres'); // `main`, reads SQL_POSTGRES_*
SqlKnex.named('cache').configure('sqlite'); // reads SQL_SQLITE_CACHE_*
SqlKnex.create('reports')
  .configure('postgres', { host, database, user, password }) // options, no env
  .native({ searchPath: ['app'] }) // knex's own config
  .attach();

@Injectable()
class UserService {
  @InjectKnex()
  accessor kx!: SqlKnex;

  async rename(id: number, name: string): Promise<void> {
    await this.kx.native('users').where({ id }).update({ name }); // PostgreSQL, MySQL, Oracle
    await this.kx.execute(this.kx.native('users').where({ id }).update({ name })); // every type
  }
}
```

- `.configure(type, options?)` is required: the type and its driver's options, typed by the type.
  Without options the driver's config is read at bootstrap, under the knex's name like a
  connection of that name. `.native(options)` takes knex's own config without `connection` and
  `pool`; the client follows the type unless it is given there.
- **The connection.** At bootstrap the knex loads the driver of the type and opens a connection
  of its own with it, named `knex-{name}` so it never shares the state, metrics or hooks of an
  attached connection of the knex's name (sql-t114); it is not in `sqls`, and the knex closes it at shutdown
  (a failure to close is logged as a warning). When the
  application has attached a connection of that driver with the same parameters (the options and
  no `.native(...)` of the driver), the knex shares it instead, and that connection's lifecycle
  closes it; two such connections stop the start (`leyyo.sql.ambiguous-share`). `eager` is not a
  parameter: it says when a connection opens, not where it goes, so a connection that differs only
  in it is shared. A shared connection left for its first statement opens at the knex's start,
  after `SqlHost`, through the connection itself, so its state and health check are its own; the
  knex reads its client then. A shared connection that is `.optional()` and cannot open never
  stops the start: it is logged as down and tried again in the background, `native` fails at once
  with `SqlUnavailableError` (503) while it is down, and the knex builds its client on its first
  use once the connection is back (sql-t319). A type
  whose driver is not installed stops the start (`leyyo.sql.knex.missing-driver`).
- **Attached later.** A knex may be attached after the start resolved the others: inside a
  bootstrap or a ready hook, or while the application runs. It resolves as it is attached, the
  same way: it shares an attached connection with its parameters (one opened at start, or one
  attached late before it, or right after it in the same run of code), otherwise it opens its
  own. Attach the connection before the knex: one attached in a later hook finds the knex on
  a connection of its own already. During the start `SqlKnexHost.resolveLate` (a `ready` and
  `verify` hook) waits for it, so a missing driver or a connection that cannot open still stops
  the start; while the application runs the failure is logged as an error and the knex stays
  `not-resolved`. The resolve is asynchronous: code that uses the knex in the hook that attaches
  it awaits it first, `await SqlKnex.named('reports').configure('postgres').attach().resolve()`
  (sql-t455).
- **`await`.** `native` runs on the connection: `await`, transactions and streams work on every
  type, and knex never closes the connection (sql-t121, sql-t347). On PostgreSQL, MySQL and Oracle (and on the pooled
  types of other packages) it takes the connection's own pool. On MSSQL it leases the tedious
  connections of the mssql pool, one per query or transaction (knex loads `tedious`, the one mssql
  installs). On SQLite it runs on the `node:sqlite` database through a knex client of its own and
  holds it like the connection's own transactions do (`SqlSqlite.lease()`), so the connection's
  statements wait for a knex transaction and never run inside it (sql-t125); a knex transaction takes
  the file's write lock when it starts, as the connection's own do, unless it says `readOnly: true`
  (sql-t469); `useNullAsDefault` is on.
  Streams on PostgreSQL need `pg-query-stream`, which knex loads and this package does not
  install. On Oracle a `.stream()` without options gets `{}` and gives its rows as objects, as
  queries do: oracledb 6 refuses `undefined` options, and knex never ended such a stream nor gave
  its connection back (sql-t123).
- **`@Transactional`.** A transaction of the leyyo connection (`@Transactional` of `@leyyo/sql`,
  `database.transaction(...)`) covers the statements of the knex on every type: inside its work
  knex runs on the connection the transaction holds (`database.activeNative()`, read at every
  statement), so they are committed and rolled back with it, next to the connection's own
  statements (sql-t429, sql-t431, sql-t433, sql-t435, sql-t436). A `native.transaction(...)` inside
  it is a savepoint of that transaction, as knex's own nested transactions are: a throw or
  `trx.rollback()` undoes only its statements, and its isolation level is not applied (sql-t430,
  sql-t432). Outside one, a knex transaction is knex's own. On MSSQL the transaction's one
  connection runs one request at a time, so await the statements of the knex and of the connection
  one after the other inside it. On Oracle, what knex adds to a connection it runs on stays off the
  transaction's connection, and knex's commit after each statement does nothing there. A type of
  another package joins when its entry gives `heldOf`.
- `execute(query)` runs a query, a raw statement or a schema change through the connection's
  `execute`, with the error classes of `@leyyo/sql`; on MSSQL the affected rows of an update or a
  delete come from the `select @@rowcount` knex adds. Errors of `await kx.native(...)` are the
  library's; `kx.database.mapError(e)` maps them.
- **Other types.** A package adds its own type, for its own driver, with
  `sqlKnexTypes.register(type, { client, isPooled, poolOf, heldOf, config, packageName, load })` and adds its
  options to `SqlKnexTypes` (`declare module '@leyyo/sql-knex'`). This creates nothing, so it is
  not an attach. leyyo/newsql-mono registers `cockroachdb`, `yugabytedb` and `tidb` this way.

<!-- lists:start -->

## Environment variables

None: the package reads no environment variable.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                               | Message                                                           |
| ---------------------------------- | ----------------------------------------------------------------- |
| `leyyo.sql.ambiguous-share`        | Several SQL connections have the parameters of this knex          |
| `leyyo.sql.invalid-name`           | A knex name is kebab-case                                         |
| `leyyo.core.setup.attached`        | This knex setup is already attached; create a new one             |
| `leyyo.sql.knex.duplicate-name`    | A knex of this name is already attached                           |
| `leyyo.sql.knex.duplicate-type`    | A knex database type of this name is already registered           |
| `leyyo.sql.knex.missing-driver`    | The knex type ${type} needs ${entry.packageName}; install it      |
| `leyyo.sql.knex.missing-options`   | A knex setup needs .configure(...) before .attach()               |
| `leyyo.sql.knex.not-found`         | No knex of this name                                              |
| `leyyo.sql.knex.not-resolved`      | The SQL connection of a knex is known once the application starts |
| `leyyo.core.setup.repeated-option` | .${method}() can be called once on a knex setup                   |
| `leyyo.sql.knex.unknown-type`      | No knex database type of this name                                |

## Literals

The package defines no literals.

<!-- lists:end -->
