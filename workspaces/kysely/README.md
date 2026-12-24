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

░██                                     ░██
░██                                     ░██
░██    ░██░██    ░██ ░███████  ░███████ ░██░██    ░██
░██   ░██ ░██    ░██░██       ░██    ░██░██░██    ░██
░███████  ░██    ░██ ░███████ ░█████████░██░██    ░██
░██   ░██ ░██   ░███       ░██░██       ░██░██   ░███
░██    ░██ ░█████░██ ░███████  ░███████ ░██ ░█████░██
                 ░██                              ░██
           ░███████                         ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 query-builder
🟩 kysely
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/sql-kysely

Kysely on a SQL database of a type: `postgres`, `mysql`, `sqlite`, and the types other packages
register. Applications import `kysely` from the `/sdk` entry (`import { kysely } from '@leyyo/sql-kysely/sdk'`),
never from the main entry, and never install it themselves (sql-t346); they install the
driver of the type they use (`@leyyo/sql-postgres`, ...), an optional peer of this package, loaded
at bootstrap.

```ts
import { InjectKysely, SqlKysely } from '@leyyo/sql-kysely';

interface Database {
  users: { id: number; name: string };
}

SqlKysely.configure('postgres'); // `main`, reads SQL_POSTGRES_*
SqlKysely.named('cache').configure('sqlite'); // reads SQL_SQLITE_CACHE_*
SqlKysely.create('reports')
  .configure('mysql', { host, database, user, password }) // options, no env
  .native({ log: ['error'] }) // Kysely's own config: plugins, log
  .attach();

@Injectable()
class UserService {
  @InjectKysely()
  accessor kx!: SqlKysely<Database>;

  async rename(id: number, name: string): Promise<void> {
    await this.kx.native.updateTable('users').set({ name }).where('id', '=', id).execute();
  }
}
```

- `.configure(type, options?)` is required: the type and its driver's options, typed by the type.
  Without options the driver's config is read at bootstrap, under the instance's name like a
  connection of that name. `.native(options)` takes Kysely's own config without the dialect.
- **The connection.** At bootstrap the instance loads the driver of the type and opens a
  connection of its own with it, named `kysely-{name}` so it never shares the state, metrics or
  hooks of an attached connection of the instance's name (sql-t140); it is not in `sqls`, and the instance
  closes it at shutdown (a failure to close is logged as a warning). When
  the application has attached a connection of that driver with the same parameters (the options
  and no `.native(...)` of the driver), the instance shares it instead, and that connection's
  lifecycle closes it; two such connections stop the start (`leyyo.sql.ambiguous-share`). `eager`
  is not a parameter: it says when a connection opens, not where it goes, so a connection that
  differs only in it is shared. A shared connection left for its first statement opens at the
  instance's start, after `SqlHost`, through the connection itself, so its state and health check
  are its own; the instance reads its client then. A shared connection that is `.optional()` and
  cannot open never stops the start: it is logged as down and tried again in the background,
  `native` fails at once with `SqlUnavailableError` (503) while it is down, and the instance builds
  its Kysely on its first use once the connection is back (sql-t320).
  A type whose driver is not installed stops the start (`leyyo.sql.kysely.missing-driver`).
- **Attached later.** A Kysely instance may be attached after the start resolved the others: inside a
  bootstrap or a ready hook, or while the application runs. It resolves as it is attached, the
  same way: it shares an attached connection with its parameters (one opened at start, or one
  attached late before it, or right after it in the same run of code), otherwise it opens its
  own. Attach the connection before the instance: one attached in a later hook finds the instance on
  a connection of its own already. During the start `SqlKyselyHost.resolveLate` (a `ready` and
  `verify` hook) waits for it, so a missing driver or a connection that cannot open still stops
  the start; while the application runs the failure is logged as an error and the instance stays
  `not-resolved`. The resolve is asynchronous: code that uses the instance in the hook that attaches
  it awaits it first, `await SqlKysely.named('reports').configure('postgres').attach().resolve()`
  (sql-t454).
- `native` is a `Kysely<DB>` on the connection's own client, through Kysely's dialect of the type:
  the `pg` pool (PostgreSQL), the callback pool under the `mysql2` pool (MySQL), the `node:sqlite`
  database (SQLite). On SQLite every statement and every transaction of Kysely holds the
  connection in the driver's queue (`SqlSqlite.lease()`), so the statements of other code on the
  same connection wait for a Kysely transaction instead of running inside it, and the other way
  round; a statement of the connection itself (`database.execute`) inside the work of a Kysely
  transaction waits forever, so run it on the transaction. A Kysely transaction takes the file's
  write lock when it starts, as the connection's own do, unless its access mode is `read only`
  (sql-t470). Destroying the Kysely instance never ends that pool or closes that database (sql-t139, sql-t144).
  Errors are Kysely's and the library's; `kx.database.mapError(e)` maps them to the error classes
  of `@leyyo/sql`.
- **`@Transactional`.** A transaction of the leyyo connection (`@Transactional` of `@leyyo/sql`,
  `database.transaction(...)`) covers the statements of Kysely on the three types: inside its work
  Kysely runs on the client the transaction holds (`database.activeNative()`, read at every
  statement), so they are committed and rolled back with it, next to the connection's own
  statements (sql-t424, sql-t426, sql-t428). A `native.transaction()` inside it is a savepoint of
  that transaction: a throw undoes only its statements, and its isolation level and access mode are
  not applied (sql-t425, sql-t427). Outside one, a Kysely transaction is Kysely's own. A type of
  another package joins when its entry says `isJoining` and its pool gives the transaction's client.
  A layer that builds its own Kysely on a type's dialect (`sqlKyselyTypes.find(type).dialectOf(db)`)
  joins the same way by wrapping it: `new SqlKyselyJoinDialect(dialect, db)` when the entry says
  `isJoining`.
- MSSQL and Oracle are not types yet: Kysely's MSSQL dialect runs on tedious, not on the `mssql`
  pool of `@leyyo/sql-mssql`, and Kysely has no dialect of its own for Oracle.
- **Other types.** A package adds its own type with `sqlKyselyTypes.register(type, { config,
packageName, load, dialectOf })` and adds its options to `SqlKyselyTypes`
  (`declare module '@leyyo/sql-kysely'`). This creates nothing, so it is not an attach.
