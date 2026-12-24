<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██                           ░██░██   ░██
                    ░██                           ░██      ░██
 ░███████  ░████████░██        ░███████  ░████████░██░██░████████░███████
░██       ░██    ░██░██░██████░██       ░██    ░██░██░██   ░██  ░██    ░██
 ░███████ ░██    ░██░██        ░███████ ░██    ░██░██░██   ░██  ░█████████
       ░██░██   ░███░██              ░██░██   ░███░██░██   ░██  ░██
 ░███████  ░█████░██░██        ░███████  ░█████░██░██░██    ░████░███████
                 ░██                           ░██
                 ░██                           ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 sqlite
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (node:sqlite).

# @leyyo/sql-sqlite

The SQLite driver of `@leyyo/sql`, on the built-in `node:sqlite`; no other dependency.

```ts
import { SQL_SQLITE_CONFIG, SqlSqlite } from '@leyyo/sql-sqlite';

const main = SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach(); // SQL_SQLITE_*
const cache = SqlSqlite.create('cache')
  .configure({ file: './data/cache.db' }) // `:memory:` for a database in memory
  .native({ enableForeignKeyConstraints: true }) // the options of node:sqlite
  .attach();

await cache.execute('SELECT * FROM items WHERE id = ?', [1]);
await cache.execute('SELECT * FROM items WHERE id = :id', { id: 1 });
```

| Key                                 | Field                 |
| ----------------------------------- | --------------------- |
| `SQL_SQLITE_FILE`                   | `file`                |
| `SQL_SQLITE_IS_READ_ONLY`           | `isReadOnly`          |
| `SQL_SQLITE_ACQUIRE_TIMEOUT_MS`     | `acquireTimeoutMs`    |
| `SQL_SQLITE_BUSY_TIMEOUT_MS`        | `busyTimeoutMs`       |
| `SQL_SQLITE_STREAM_IDLE_TIMEOUT_MS` | `streamIdleTimeoutMs` |
| `SQL_SQLITE_EAGER`                  | `eager`               |

The connection opens on its first statement (or transaction, stream, batch), and the driver loads
`node:sqlite` then; its config is still checked at start. `eager: true` (`SQL_SQLITE_EAGER`, or
`SQL_EAGER` for every connection) opens it at bootstrap (see "When a connection opens" of
`@leyyo/sql`).

Statements run synchronously in the process; `native` is the `DatabaseSync` of `node:sqlite`.
`RAISE(...)` in a trigger comes out as `SqlRaisedError` with its message.

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is that same
`DatabaseSync`, held by the transaction: a statement run on it there runs in the transaction, at
once. Outside one it is `undefined`, and code that runs its own statements takes a lease (below).
Never `exec` a `BEGIN`, `COMMIT` or `ROLLBACK` on it, and never `close()` it (the rules are in the
README of `@leyyo/sql`).

One statement, stream or transaction holds the connection at a time; the others wait for it. Inside
the work of a transaction a statement of the connection joins it (the base's ambient transaction);
one that leaves it (`@Transactional` with `requires-new` or `not-supported`) would wait for the
transaction forever, so it is a developer error (`leyyo.sql.sqlite.statement-in-transaction`).

Code that runs its own statements on `native` (a knex of `@leyyo/sql-knex`) holds it the same way:

```ts
const lease = await cache.lease();
try {
  lease.native.exec('BEGIN'); // ... the connection's own statements wait
} finally {
  lease.release();
}
```

Timeouts (2026-11-15) are generous ceilings that only stop waiting forever: a statement, a
transaction or a lease waits for the one connection at most `acquireTimeoutMs` (60 s, longer than a
pool's, since every statement of the file waits behind the transaction that runs), then
`SqlTimeoutError` (504); the callers behind it still get the connection. A stream whose reader
takes no row for `streamIdleTimeoutMs` (60 s) ends and frees the connection, and the reader's next
read throws `SqlTimeoutError`. `0` turns each off.

SQLite runs in this process, so a statement never goes on behind a caller that gave up: a statement
runs synchronously on the thread (`node:sqlite`), and no timer can stop it while it runs (sql-t351). There is
no statement timeout therefore, and nothing to cancel; `node:sqlite` has no way to interrupt a
running statement (SQLite's `sqlite3_interrupt` is not exposed). A long statement blocks the
event loop until it ends: bound its work in SQL (`LIMIT`, an index) or run it in a worker thread
with its own connection.

## Several processes on one file

SQLite lets one connection write a file at a time. A statement that finds the file locked by another
process (or another connection of this one) waits at most `busyTimeoutMs`
(`SQL_SQLITE_BUSY_TIMEOUT_MS`, SQLite's busy timeout), then fails with `SqlTimeoutError` ("database is
locked"). The default is 5 s, that of better-sqlite3 and of the SQLite drivers of Python and Go;
`node:sqlite` itself has 0, so two pods or workers on one file fail each other's writes at once
(sql-t464, sql-t465). Unlike the other timeouts `0` does not wait forever here: it never waits.
`timeout` of `.native(...)` wins over it. A database in memory has no such lock.

**The wait blocks the event loop.** `node:sqlite` is synchronous: while a statement waits for the lock
the process answers no request and no health check and fires no timer, for up to `busyTimeoutMs`. It
ends as soon as the lock is free, usually after milliseconds, since a small write holds it that long;
the 5 s are reached only when another process holds it (a long transaction, a migration, a debugger).
A server that must never freeze that long takes a lower value (`250`) and retries on
`SqlTimeoutError`, or `0`; a job or a command-line tool may take a higher one. Keep write transactions
short: no HTTP call inside.

- **Two connections of one process.** While one holds a write transaction open across an `await`, a
  write of the other blocks the thread the first one needs to commit: it always waits the whole
  `busyTimeoutMs`, then fails. Use one connection per file in a process; its statements queue without
  blocking (`acquireTimeoutMs`).
- **A transaction that reads before it writes.** SQLite does not wait where the wait could be a
  deadlock: when another connection writes at that moment, the first write after a read in the same
  transaction may fail at once, whatever the timeout (sql-t466). The driver opens a transaction with a
  plain `BEGIN`; start it with a write, or run it again on `SqlTimeoutError`.
- **WAL.** The driver sets no journal mode; a new file has SQLite's default (`delete`), where a
  commit waits for the readers and they for it. In WAL mode readers do not block the writer nor the
  writer the readers, so only writers wait for each other. The mode stays in the file, so it is set
  once, e.g. in a setup step: `await db.execute('PRAGMA journal_mode = WAL')`, outside a
  transaction. All processes must be on one host: WAL does not work over a network file system.

<!-- lists:start -->

## Environment variables

| Key                                 | Type                 | Default    | Secret | Aliases |
| ----------------------------------- | -------------------- | ---------- | ------ | ------- |
| `SQL_SQLITE_FILE`                   | text                 | (required) |        |         |
| `SQL_SQLITE_IS_READ_ONLY`           | boolean              | false      |        |         |
| `SQL_SQLITE_ACQUIRE_TIMEOUT_MS`     | integer              | 60000      |        |         |
| `SQL_SQLITE_BUSY_TIMEOUT_MS`        | integer              | 5000       |        |         |
| `SQL_SQLITE_STREAM_IDLE_TIMEOUT_MS` | integer              | 60000      |        |         |
| `SQL_SQLITE_EAGER`                  | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
