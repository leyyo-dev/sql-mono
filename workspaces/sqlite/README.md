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
with its own connection. Waiting for the file's lock is bounded by `timeout` of `.native(...)`
(SQLite's busy timeout).

<!-- lists:start -->

## Environment variables

| Key                                 | Type                 | Default    | Secret | Aliases |
| ----------------------------------- | -------------------- | ---------- | ------ | ------- |
| `SQL_SQLITE_FILE`                   | text                 | (required) |        |         |
| `SQL_SQLITE_IS_READ_ONLY`           | boolean              | false      |        |         |
| `SQL_SQLITE_ACQUIRE_TIMEOUT_MS`     | integer              | 60000      |        |         |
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
