# Use cases

The reasons behind the features of leyyo/sql-mono, written down so the examples, the tutorials and
the getting-started guide (Phase 6 of `todo.md` in leyyo/common-mono) can tell the story behind
each API. One section per feature: the situation a team meets, what a NestJS team does about it
today, what Leyyo offers, and what it brings. The design is in `design.md`.

## One error class set for five databases (2026-11-01, 2026-11-14)

**Situation.** A duplicate key is SQLSTATE `23505` on PostgreSQL, `ER_DUP_ENTRY` (1062) on MySQL,
2627 on SQL Server, `ORA-00001` on Oracle and `SQLITE_CONSTRAINT_UNIQUE` on SQLite. An error
handler that answers 409 for a duplicate, 503 for a lost connection and 504 for a timeout has to
know all of them.

**In NestJS.** The libraries' errors pass through as they are. TypeORM wraps them in
`QueryFailedError` with the driver's code inside; Prisma has its own `P2002` codes. Teams write an
exception filter per database, and a timeout, a full pool and a down server often all end as 500.

**What Leyyo offers.** Every driver maps its library's errors to one set of classes in
`@leyyo/sql`, each extending a base class of `@leyyo/core` with its status: `SqlDuplicateError`
(409), `SqlIntegrityError` (422), `SqlDeadlockError` (409), `SqlTimeoutError` (504),
`SqlQuotaError` (429), `SqlUnavailableError` (503), `SqlQueryError`, `SqlRaisedError`, ... The
original error is the `cause`; no class carries a code.

```ts
try {
  await db.execute('INSERT INTO users (email) VALUES ($1)', [email]);
} catch (e) {
  if (e instanceof SqlDuplicateError && e.fields.includes('email')) {
    throw new FieldTakenError({ entity: 'user', field: 'email' });
  }
  throw e;
}
```

**What it brings.**

- Callers recognize errors by class, the same on every database and in knex, Kysely and the ORM
  adapters, which reuse the mapping.
- A busy server (`SqlQuotaError`) or a full pool (`SqlTimeoutError`) never marks the connection
  down; only `SqlUnavailableError` does.
- `mapError(e)` maps errors of the library's own client too, when the application wants them.

**sql-u12**

## Named connections with one setup for every database (2026-11-01, `dsr` 2026-11-08)

**Situation.** A service talks to its main PostgreSQL, a reporting replica and a local SQLite
cache. Each library has its own config shape, its own pool options and its own env variables.

**In NestJS.** `TypeOrmModule.forRoot` / `forRootAsync` with named connections and
`@InjectDataSource('reports')`, which is mature for TypeORM. Raw drivers (`pg`, `mysql2`) get a
custom provider per project.

**What Leyyo offers.** One setup chain per driver with the same Leyyo options, a config class per
driver (`SQL_POSTGRES_*`, a named connection `SQL_POSTGRES_REPORTS_*`), a pool by name and a lazy
`@InjectSql` accessor.

```ts
SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // SQL_POSTGRES_*
SqlSqlite.create('cache').configure({ file: './data/cache.db' }).attach();

@Injectable()
class ReportService {
  @InjectSql(SqlPostgres, 'reports')
  accessor pg!: SqlPostgres; // typed `native`: pg's Pool
}
```

**What it brings.**

- The same options (`pool`, `connectTimeoutMs`, `statementTimeoutMs`, `ssl`) on PostgreSQL,
  MySQL, SQL Server, Oracle and SQLite.
- Connections open on their first statement (at bootstrap when eager) and close at shutdown, with
  a bounded close (8 s) that never holds the process.
- The driver is the only package that installs its library, so one copy runs per process.
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API. `request` is only
  reserved today: every driver runs `process` only and refuses it at attach
  (`leyyo.sql.unsupported-scope`).

**sql-u13**

**sql-d302** sql-t299 — `connectionScope: 'request'` on a Node.js driver: refused at attach, never ignored.

**sql-e303** sql-t300 — A driver that lists `request` in its `connectionScopes` runs per request.

**sql-d316** sql-t300 — `eager` with `connectionScope: 'request'`: refused
(`leyyo.sql.eager-request`), the option at attach, or `SQL_EAGER=true` at start; never ignored.

## Statements in the database's own dialect, the client for the rest (2026-11-01)

**Situation.** A team copies a statement from its database tool and wants it to run as it is, but
also wants transactions with retries, streams and batches without dropping to the raw client.

**In NestJS.** Raw drivers or `dataSource.query()` of TypeORM; retries of a deadlock are written by
hand.

**What Leyyo offers.** `execute(sql, params)` runs a statement in the database's own placeholders
(`$1`, `?`, `@name`, `:name`); `transaction(work, { isolation, isReadOnly, retries })` runs work on
one connection and runs it again on `SqlDeadlockError`; `stream` and `batch` cover the rest;
`native` is the library's client for anything else.

```ts
await db.transaction(
  async (tx) => {
    await tx.execute('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [100, from]);
    await tx.execute('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [100, to]);
  },
  { isolation: 'serializable', retries: 3 },
);
```

**What it brings.**

- No SQL rewriting: a statement from the database's own tools runs unchanged.
- Deadlock and serialization retries with backoff, in one option.
- Rows come back as the library gives them; only the envelope (`rows`, `affected`) is shared.

**sql-u14**

## Timeouts that stop waiting forever, and stop the server too (2026-11-15, 2026-11-16)

**Situation.** A slow statement holds a connection; the caller gives up, but the statement keeps
running on the server. A pool with no free connection waits without limit.

**In NestJS.** The libraries' defaults, which differ: mysql2 gives up on the client and leaves the
statement running; pg has no statement timeout unless the session sets one. Teams discover this in
production.

**What Leyyo offers.** Generous default ceilings on every driver (`SQL_TIMEOUT_DEFAULTS`: connect
10 s, a free connection 10 s, a statement 5 min, an idle stream 60 s), each configurable. Past its
timeout a statement is stopped on the server too: PostgreSQL's `statement_timeout`, SQL Server's
attention, Oracle's `callTimeout`, and on MySQL a `KILL CONNECTION` on a separate connection.

**What it brings.**

- A caller gets `SqlTimeoutError` at once; the server does not keep the work running behind it.
- knex and Kysely over the same pools behave the same.
- Time and size settings are range-checked at `.attach()` (`leyyo.sql.invalid-options`).
- Several processes on one SQLite file wait for each other's writes (`busyTimeoutMs`, 5 s,
  2026-12-24), where plain `node:sqlite` fails at once with "database is locked" (sql-t465); so do
  transactions that read before they write, and processes that migrate the file at the same time
  (sql-t466, sql-t467).
- An ORM that brings its own SQLite (Prisma, TypeORM, Sequelize) on the file of a `SqlSqlite` is
  refused at the start (2026-12-24): two copies of SQLite in one process ignore each other's locks and
  damage the file. In NestJS nothing notices (sql-t471, sql-t472).

**sql-u15**

## knex and Kysely on the same connection (2026-11-07, 2026-11-13)

**Situation.** Part of the team writes raw SQL, part prefers a query builder. Two libraries usually
mean two pools, two configs and two sets of errors.

**In NestJS.** `nestjs-knex` and `nestjs-kysely` give a module per library, each with its own pool.

**What Leyyo offers.** `@leyyo/sql-knex` and `@leyyo/sql-kysely` are virtual layers over a database
type: they build the type's driver connection, or share an attached one with the same parameters;
knex runs on the connection's pool, so `await`, transactions and streams work on every type,
SQL Server and SQLite included.

```ts
const kx = SqlKnex.create().configure('postgres').attach();
await kx.native('users').where({ id: 7 });

SqlKysely.configure('postgres'); // `main`, reads SQL_POSTGRES_*
```

**What it brings.**

- One pool per database, whichever API runs the query.
- The error classes, timeouts and metrics of the driver reach the builders.
- Other packages register their types (`sqlKnexTypes`), as leyyo/newsql-mono does for CockroachDB,
  YugabyteDB and TiDB.

**sql-u16**

**sql-e413** sql-t123 — knex `.stream()` without options on Oracle: oracledb 6 refuses
`undefined` options, and knex swallowed that error after taking the connection, so the stream
never ended and kept its connection; `@leyyo/sql-knex` passes `{}` and asks for rows as objects,
as its queries give them.

## Transactions on service methods: `@Transactional` (2026-11-18)

**Situation.** A transfer debits one account and credits another; both must commit or neither.
Passing a `tx` through every repository call clutters the code and is easy to forget once.

**In NestJS.** `@nestjs-cls/transactional` gives this today, with an adapter per library; plain
TypeORM or knex code passes the transaction by hand.

**What Leyyo offers.** `@Transactional` runs a service method in a transaction of a connection,
Spring's way. Inside it every `execute`, `stream` and `batch` of the same connection joins the
transaction (an ambient transaction per connection), so repositories need no `tx`.

```ts
@Injectable()
class TransferService {
  @Transactional({ isolation: 'serializable' })
  async transfer(from: string, to: string, amount: number): Promise<void> {
    await this.accounts.debit(from, amount);
    await this.accounts.credit(to, amount); // the same transaction
  }
}
```

**What it brings.**

- Spring's propagations (`SqlPropagation`): `required`, `requires-new`, `supports`, `mandatory`,
  `never`, `not-supported`, with `isolation`, `isReadOnly` and `retries` of `transaction(...)`.
- Work that goes on after the transaction ended runs outside it, never in a closed one.
- On SQLite, a statement that would wait for its own transaction forever is a developer error
  instead of a hang; so is a write that would wait for a transaction of another connection of the
  same process, which used to freeze it for 5 s (sql-t468).
- Built on `defineMethodInterceptor` of `@leyyo/core`, like `@Retryable` and `@CircuitBreaker`.

**sql-u17**

## Migrations and seeds: `@leyyo/sql-migrate` (2026-11-18)

**Situation.** A service changes its schema with each release and needs starting data per
environment. Run by hand, a step is forgotten on one server; run at start by every pod, two pods
apply the same step at once. One project may hold PostgreSQL and MySQL side by side.

**In NestJS.** Nothing of its own: TypeORM's or MikroORM's migrations when that ORM is used (each
with its own CLI), or Flyway, Liquibase, Knex migrations beside the application. Seeding is a
script of the team's, and nothing keeps two pods from running the same step.

**What Leyyo offers.** Flyway's model in a package on top of the connections. SQL steps are files
in the application's assets, by driver type and connection name
(`migrations/postgres/main/V001__create_orders.sql`, `migrations/mysql/reports/...`); TS steps
are `migrations.define({ connection, version, name, up })`. Seeds go per environment
(`seeds/{tech}/{connection}/{environment}/S001__roles.sql`, `seeds.define(...)`), and a seed of an
entity's table goes through its repository, so system fields, caches and events are right.

```bash
leyyo migrate                     # every connection
leyyo migrate --mysql reports     # the MySQL connection reports
leyyo seed --postgres             # the PostgreSQL connection main
leyyo start --migrate --seed      # the same at start (SQL_MIGRATE_ON_START, SQL_SEED_ON_START)
```

**What it brings.**

- A history table per connection with a checksum of each SQL file: a changed file is a developer
  error, a removed one a warning; steps go forward only.
- One pod runs the steps, the others wait: the database's own lock (an advisory lock,
  `GET_LOCK`, `sp_getapplock`), held for the run.
- Each step in a transaction (a savepoint) where the database rolls back DDL; a failed step leaves
  no history row.
- Migrations run before anything serves, seeds last in bootstrap, once the container and every
  connection are up.
- A pod that does not run them reads the history at start without the lock and warns when it
  holds a step the code lacks (a pod of an older image on a newer schema; 2026-12-18,
  `SQL_MIGRATE_SHOULD_CHECK`).

**sql-u18** sql-t414, sql-t415, sql-t416, sql-t417

## An ORM on the connection joins its transaction: `activeNative()` (2026-12-19)

**Situation.** A service method is `@Transactional` and writes through Drizzle (or Prisma, Kysely,
knex) that shares the leyyo connection. The ORM runs on the pool, so its statements take another
connection: they are not rolled back with the method, and they do not see what it wrote. On SQLite
it worked by accident of the one connection; the same code on PostgreSQL did not join.

**In NestJS.** `@nestjs-cls/transactional` has an adapter per library, each keeping the library's
own transaction object in the request context; a library without an adapter does not join.

**What Leyyo offers.** `db.activeNative()` gives the client of the driver's library that holds the
open transaction of the running call (pg's `PoolClient`, a mysql2 or Oracle connection, the
`Transaction` of mssql or node-firebird, SQLite's `DatabaseSync`), and `undefined` outside one:

```ts
const client = db.activeNative() ?? db.native; // the transaction's client, else the pool
await drizzle(client).insert(notes).values(note);
```

**What it brings.**

- One line makes an adapter join: its statements are committed and rolled back with the
  transaction, also inside a savepoint (`nested`).
- The rules are in the JSDoc and the README: run statements, never commit, roll back, release or
  keep the client.
- A driver that cannot give a client throws `leyyo.sql.no-transaction-native` instead of letting
  the adapter fall back to the pool and run outside the transaction without a sign.
- The shared suite checks it on every driver, with a statement of the library's own.

**sql-u422** sql-t419, sql-t420, sql-t421

## knex and Kysely in a `@Transactional` method (2026-12-23)

**Situation.** A service method is `@Transactional` and writes one row through the connection and
one through the knex or the Kysely instance that shares it; both must be kept or neither.

**In NestJS.** `@nestjs-cls/transactional` with its Knex or Kysely adapter; the code reads the
transaction from `txHost.tx` instead of the injected instance.

**What Leyyo offers.** `SqlKnex.native` and `SqlKysely.native` follow the open transaction of the
running call on PostgreSQL, MySQL and SQLite: nothing to pass, the injected instance stays the
object the code uses. A transaction of knex or Kysely begun inside is a savepoint of the open one;
outside one it is the library's own.

knex also joins on SQL Server and Oracle.

**What it does not bring.** The types other packages register, until they say how (`heldOf`,
`isJoining`). The isolation level a nested transaction asks for is not applied.

**sql-u434** sql-t424, sql-t425, sql-t426, sql-t427, sql-t428, sql-t429, sql-t430, sql-t431, sql-t432, sql-t433, sql-t435, sql-t436

## A shared suite every driver passes

**Situation.** Five drivers written by hand drift: one maps a timeout differently, one closes its
pool twice.

**In NestJS.** Each module is tested by its own maintainers; nothing checks that they behave alike.

**What Leyyo offers.** `sqlSuite` of `@leyyo/sql-testing` (a dev dependency, next to
Vitest) is the suite every driver must pass: setup checks,
the pool, `execute`, the error classes. SQLite runs it always, in memory; the server drivers run it
when their host is set (`SQL_POSTGRES_HOST`, ...).

**What it brings.**

- Behaviour is the same on every database, checked on every change.
- Unit tests of an application can run on SQLite with the same error classes.

**sql-u19**

## Health, metrics and lifecycle hooks of every connection

**Situation.** Each connection should show up in readiness checks, count its queries and tell
other systems when it opened or closed.

**In NestJS.** `@nestjs/terminus` has a TypeORM indicator; Prometheus metrics per connection are
written by hand.

**What Leyyo offers.** Every connection is a connection of `@leyyo/core` with a `ping`, counts
`sql_queries_total` and `sql_query_duration_seconds`, and sends `opened` and `closed` through
`sqls.hook(...)`.

**What it brings.**

- Readiness and metrics without wiring, the same for all five databases.

**sql-u20**

## "This e-mail is taken" as the error of its field (2026-11-26)

**Situation.** A sign-up form must say "this e-mail is already taken" under the e-mail field. The
check looks like validation, but it needs the database, and checking before the write races: two
requests both pass it, so the unique constraint must guard anyway. And the database's errors name
the clash each in its own way: PostgreSQL in `detail` (`Key (email)=(ann@example.com)`), SQLite
in its message (`UNIQUE constraint failed: users.email`), Oracle 23ai with the table and the
columns, MySQL and SQL Server only with the name of the key.

**In NestJS.** The usual answer is an async class-validator constraint (`@IsEmailUnique()`) that
queries the repository before the handler runs. Getting the repository into the constraint needs
`useContainer(app.select(AppModule), { fallbackOnErrors: true })` and an `@Injectable()`
constraint class (nest#528 has years of workarounds); the check still races, runs a query on every
validation, and tells strangers which e-mail addresses have accounts. The clash that still
happens comes back as the driver's error, which teams parse by hand.

**What Leyyo offers.** Field rules stay synchronous and pure (rule-mono's `CONTRIBUTING.md`, "Field
rules are synchronous and pure"); the write is the check. `SqlDuplicateError` (409) names the
`table` and the `fields` of the taken key, never the values: from the error itself where the
database tells the columns (PostgreSQL, SQLite, Oracle 23ai), from `.uniques(...)` of the setup
where it tells only the constraint (MySQL, SQL Server); a declared constraint wins. The service
turns it into its own error of the field, one class for the kind (`{ entity, field }`), which a
front end shows under that field.

```ts
SqlMysql.create()
  .configure(SQL_MYSQL_CONFIG)
  .uniques({ uq_users_email: ['email'] })
  .attach();

try {
  await db.execute('INSERT INTO users (id, email) VALUES (?, ?)', [id, email]);
} catch (e) {
  if (e instanceof SqlDuplicateError && e.fields.includes('email')) {
    throw new FieldTakenError({ entity: 'user', field: 'email' });
  }
  throw e;
}
```

**What it brings.**

- One round trip and no race: the constraint decides, the error names the field.
- No async validators, no DI inside them, no query before every write.
- No values in the params: an e-mail address never reaches a log line or an answer through the
  error.
- The same shape on every driver (and Kysely, knex and the ORM adapters, which reuse the mapping),
  checked by the shared suite.

**sql-u291** sql-t283, sql-t284, sql-t285, sql-t286, sql-t287, sql-t288, sql-t289

## Seeing the statements a connection sends (2026-11-27)

**Situation.** A repository, an entity layer or a migration builds its SQL for the developer. When
a list comes back empty or a write is slow, the developer wants to see the statement that went
out, with its parameters and how long it took, without patching the driver and without writing
the password or the e-mail address of a user into the log.

**In NestJS.** TypeORM has `logging: ['query']` and a custom `Logger` class; Prisma has
`log: ['query']` events; with raw drivers teams wrap `pg.Client.prototype.query` by hand. The
parameters are written as they are, so personal data reaches the log unless someone masks it.

**What Leyyo offers.** Every statement of every driver is a `debug` line of the logger
`leyyo.sql.SqlStatements`: the connection, the text, the parameters, whether it ran in a
transaction, the rows, the result and the duration. It is turned on by its level,
`LOG_LEVELS_RULES=leyyo.sql.SqlStatements=debug`; while it is
off, nothing is built. The parameters go through the logger's masking like every field.

```dotenv
LOG_LEVELS_RULES=leyyo.sql.SqlStatements=debug
```

**What it brings.**

- One switch for every driver (and the entity layer on top), no wrapper around the library.
- Named parameters masked by the PII keys (`@password`, `@email`), any value by the known
  personal data and its shape.
- A failed statement names its error class, never its message; a batch names how many sets it
  sent, never their values.

**sql-u296** sql-t292, sql-t293

**sql-e297** sql-t294 — A failed statement writes its error class only: the message may hold a value.

**sql-e298** sql-t295 — A stream writes the rows read, a batch the number of its sets, a transaction marks its statements.

## A SQL connection that opens on its first statement (2026-11-27)

**Situation.** A service attaches a PostgreSQL connection for a few admin endpoints and a reporting
replica that only a nightly job reads. Its pods start often (autoscaling, deploys), and every start
loads `pg`, opens both pools and waits for them, though most pods never touch the replica before
they are replaced. A CLI task of the same image pays the same to run one statement.

**In NestJS.** `TypeOrmModule` initializes its `DataSource` when the module starts and retries
until it connects, unless `manualInitialization` is set and the code calls `initialize()` itself;
Prisma connects on its first query unless `$connect()` is called. The driver package is imported
with the module either way, and whether a connection opens early or late is decided per module in
code.

**What Leyyo offers.** A connection opens on its first `execute`, `transaction`, `stream` or
`batch`; its config is still read and checked at start, with every other section, so a missing key
stops the start. The driver loads its library only when the connection opens, and keeps it out of
its main entry (`@leyyo/sql-postgres/sdk`). `.configure({ eager: true })`, `SQL_POSTGRES_EAGER` or
`SQL_EAGER` opens it at bootstrap again where that matters more.

```ts
SqlPostgres.configure(SQL_POSTGRES_CONFIG); // checked at start, opened by its first statement
SqlPostgres.named('reports').configure(SQL_POSTGRES_CONFIG); // SQL_POSTGRES_REPORTS_EAGER=true to open it at start

await sqls.get().execute('SELECT 1');
```

**What it brings.**

- A pod that never uses a connection never connects nor loads its library; the start is shorter.
- The health check is `UP` without a ping until the connection opens, so a connection nobody used
  yet never takes a pod out of traffic.
- Concurrent first statements share one open.
- A first open that fails costs one statement: a required connection fails it and tries again on
  its next; an optional one is marked down, fails its statements at once and is opened again in
  the background.
- The cost moves to the first statement: it pays the connect and the load, and a wrong password
  or an unreachable server shows there, not at start. `SQL_EAGER=true` brings the start-time check
  back without a code change.
- knex and Kysely share the connection as before (`eager` is not a connection parameter) and open
  it at their own start; migrations and seeds at start open only the connections they have steps
  for.

**sql-u309** sql-t304, sql-t305, sql-t306, sql-t307, sql-t308, sql-t312

## A connection attached inside a bootstrap hook (2026-12-23)

**Situation.** A service reads from its config which database it runs on, so it loads the driver
and attaches the connection in a bootstrap hook, once the config is loaded. The hook runs after the
host of the SQL connections already opened what was attached before the start, so the new
connection is unknown to it: the first statement fails as unavailable, though the server is up,
until the application opens and closes the connection by hand.

**In NestJS.** A connection that depends on the config is `TypeOrmModule.forRootAsync` with a
factory: the module system orders it, and the data source is initialized with the module. A data
source created later by hand (`new DataSource(...)`) is the application's to initialize and to
destroy.

**What Leyyo offers.** `.attach()` at any time: before the start, inside a bootstrap or a ready
hook, or while the application runs. `SqlHost` takes the connection in as it is attached, with no
`before:` or other declaration by the application.

```ts
@Injectable()
class AppSetup {
  @OnBootstrap()
  async attach(): Promise<void> {
    if (config.get(StoreConfig).driver === 'postgres') {
      const { SqlPostgres, SQL_POSTGRES_CONFIG } = await import('@leyyo/sql-postgres');
      SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // opened by its first statement
    }
  }
}
```

**What it brings.**

- The connection opens on its first statement (an eager one before the application runs), has its
  health check and closes at shutdown, like one attached before the start.
- A wrong config key or an eager connection that cannot open still stops the start, with the same
  error; nothing fails silently. After the start such a failure is logged as an error.
- The order of the hooks does not matter: whichever hook uses the connection first opens it, once.

### Kysely, knex and the migrations on such a connection (2026-12-23)

**Situation.** The same service puts Kysely (or knex) on the connection it attached in its
bootstrap hook, and ships migrations for it. The hosts of the layers and of the migrations had
already run: the Kysely instance failed with `not-resolved` on its first query, and the connection
got its seeds without its migrations, or neither.

**In NestJS.** A query builder made by hand in a provider factory is the application's to create
and destroy; TypeORM's `migrationsRun` belongs to the data source that is initialized, whenever
that is.

**What Leyyo offers.** The layer and the migrations follow the connection: a Kysely or knex
instance attached late resolves as it is attached (sharing the connection attached before it),
and `SQL_MIGRATE_ON_START` / `SQL_SEED_ON_START` reach a connection attached inside a bootstrap
hook before the ready stage, one attached inside a ready hook before the application runs.

**What it brings.**

- A failure (a missing driver, a failing migration) stops the start, as for what was attached
  before it.
- Seeds never run on a connection whose migrations did not.
- A connection attached while the application runs is migrated by the application itself
  (`sqlMigrate.migrate(['--postgres', name])`): a schema change in a serving process is its
  decision and its error to handle. It is told once per connection that the steps of
  the start did not run for it, with the call as the fix (the developer warning
  `leyyo.sql.migrate.late.source`, 2026-12-23, sql-t460), so a forgotten call is not found in
  production by a missing table.

**sql-u449** sql-t437, sql-t438, sql-t439, sql-t440, sql-t441, sql-t442, sql-t443, sql-t444, sql-t454, sql-t455, sql-t456

## Oracle thick mode opens at start (2026-11-27)

**Situation.** A service talks to an Oracle 11g server through Instant Client (thick mode,
`SQL_ORACLE_LIB_DIR`) and to a newer one in thin mode. oracledb loads Instant Client once per
process, and never after a connection opened in thin mode. If both connections opened on their
first statement, the order of the first requests would decide whether the thick one can load its
client.

**In NestJS.** The application calls `oracledb.initOracleClient(...)` itself, early in `main.ts`,
before any module opens a pool; forgetting it, or a module that opens a thin pool first, shows as
an error at runtime.

**What Leyyo offers.** A connection in thick mode (`libDir`) is eager by default: it opens at
bootstrap and loads Instant Client there, before any thin connection opens on its first statement.
Thin connections stay lazy. `eager` of the connection (`SQL_ORACLE_EAGER`) or `SQL_EAGER` still
wins.

```ts
SqlOracle.named('legacy').configure(SQL_ORACLE_CONFIG); // SQL_ORACLE_LEGACY_LIB_DIR set: opens at start
SqlOracle.configure(SQL_ORACLE_CONFIG); // thin: opens on its first statement
```

**What it brings.**

- Mixed thin and thick connections work whatever order the requests come in.
- A missing or wrong Instant Client folder fails at start, not on the first request that needs it.
- No `initOracleClient` call in the application's code.

**sql-u310** sql-t311

## At parity with NestJS

- Named connections and injection: `TypeOrmModule` and `@InjectDataSource` give the same for
  TypeORM; TypeORM supports more databases.
- knex and Kysely themselves: `nestjs-knex` and `nestjs-kysely` wrap the same libraries.
- One placeholder style for every database is not offered (todo [3], not possible today); each
  database keeps its own.

**sql-u21**
