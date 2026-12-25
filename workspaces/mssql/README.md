<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██                                                  ░██
                    ░██                                                  ░██
 ░███████  ░████████░██       ░█████████████  ░███████░███████  ░████████░██
░██       ░██    ░██░██░██████░██   ░██   ░██░██     ░██       ░██    ░██░██
 ░███████ ░██    ░██░██       ░██   ░██   ░██ ░███████░███████ ░██    ░██░██
       ░██░██   ░███░██       ░██   ░██   ░██       ░██     ░██░██   ░███░██
 ░███████  ░█████░██░██       ░██   ░██   ░██ ░███████░███████  ░█████░██░██
                 ░██                                                  ░██
                 ░██                                                  ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 mssql
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (mssql).

# @leyyo/sql-mssql

The Microsoft SQL Server (and Azure SQL) driver of `@leyyo/sql`, on `mssql` (tedious). Applications import `mssql` from
`@leyyo/sql-mssql/sdk` and never install it themselves (sql-t339).

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/sql-mssql` loads no mssql (sql-t339). It is re-exported from the `/sdk` entry only; an application that
imported `mssql` from `@leyyo/sql-mssql` changes the import (breaking):

```ts
import { mssql } from '@leyyo/sql-mssql/sdk'; // was: import { mssql } from '@leyyo/sql-mssql'
```

```ts
import { readFileSync } from 'node:fs';
import { SQL_MSSQL_CONFIG, SqlMssql } from '@leyyo/sql-mssql';

const main = SqlMssql.create()
  .configure(SQL_MSSQL_CONFIG) // SQL_MSSQL_*
  // mssql's own config: a server signed by a private CA is verified against that CA
  .native({
    options: {
      instanceName: 'SQLEXPRESS',
      cryptoCredentialsDetails: { ca: readFileSync('/etc/ssl/certs/db-ca.pem', 'utf8') },
    },
  })
  .attach();

await main.execute('UPDATE users SET name = @name WHERE id = @id', { id: 7, name: 'Ada' });
await main.execute('SELECT * FROM users WHERE id = @p0', [7]);
```

| Key                                                                     | Field                 |
| ----------------------------------------------------------------------- | --------------------- |
| `SQL_MSSQL_HOST`                                                        | `host`                |
| `SQL_MSSQL_PORT`                                                        | `port`                |
| `SQL_MSSQL_DATABASE`                                                    | `database`            |
| `SQL_MSSQL_USER`                                                        | `user`                |
| `SQL_MSSQL_PASSWORD`                                                    | `password` (secret)   |
| `SQL_MSSQL_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`, `_ACQUIRE_TIMEOUT_MS` | `pool`                |
| `SQL_MSSQL_CONNECT_TIMEOUT_MS`                                          | `connectTimeoutMs`    |
| `SQL_MSSQL_STATEMENT_TIMEOUT_MS`                                        | `statementTimeoutMs`  |
| `SQL_MSSQL_STREAM_IDLE_TIMEOUT_MS`                                      | `streamIdleTimeoutMs` |
| `SQL_MSSQL_CANCEL_TIMEOUT_MS`                                           | `cancelTimeoutMs`     |
| `SQL_MSSQL_SSL`                                                         | `ssl`                 |
| `SQL_MSSQL_INSECURE_REASON`                                             | `insecure.reason`     |
| `SQL_MSSQL_EAGER`                                                       | `eager`               |

**Behaviour change (2026-12-02, common-1660):** off loopback the connection is encrypted with
the server's certificate verified, in every environment, through the transport policy of
`@leyyo/core` (`transportPolicy`). Before, `encrypt` was left to mssql unless `ssl` was set, and
`trustServerCertificate: true` went through unchecked.

- Without `ssl` (`SQL_MSSQL_SSL`), a host off loopback gets `encrypt: true` (unless
  `.native({ options: { encrypt } })` sets it). On loopback nothing changes: mssql's default.
- `ssl: false`, `options.encrypt: false` or `options.trustServerCertificate: true` (any
  certificate, so an impostor's too) off loopback is refused at attach (or when the config is
  read, at start) with `leyyo.core.transport.refused` (sql-t328).
- Fix: give the server's CA, `.native({ options: { cryptoCredentialsDetails: { ca } } })`, never
  `trustServerCertificate: true`. Only when something else protects the path, give the connection
  an exception with its reason, `insecure: { reason }` or `SQL_MSSQL_INSECURE_REASON`, or trust the
  network once with `TRANSPORT_TRUSTED_HOSTS`. The reason is required in `staging` and
  `production`; every exception is warned about once and listed in the health output
  (`transport-exceptions`, sql-t329). A local server in a container (`localhost`) with its
  self-signed certificate still takes `trustServerCertificate: true`.

mssql reads no environment variable of its own, so the keys have no aliases. The options are the
same without a config: `.configure({ host, port: 1433, database, user, password })`.

The connection opens on its first statement (or transaction, stream, batch), and the driver loads
`mssql` then; its config is still checked at start. `eager: true` (`SQL_MSSQL_EAGER`, or `SQL_EAGER`
for every connection) opens it at bootstrap (see "When a connection opens" of `@leyyo/sql`).

Parameters are named, `@name` (an object); an array binds `@p0`, `@p1`, ... A statement that
returns a record set counts as a read (`affected` is 0). `native` is mssql's `ConnectionPool`;
transactions, typed inputs and bulk loads go through it, and `main.mapError(e)` turns its errors
into the error classes of `@leyyo/sql`. `ssl` sets `options.encrypt`. Where `.native(...)` and the
options set the same thing, the options win and a warning is logged.

Timeouts (2026-11-15) are generous ceilings that only stop waiting forever; they never cut normal
work short (sql-t176, sql-t177). A connection opens within `connectTimeoutMs` (10 s, `connectionTimeout`); a caller
waits for a free connection at most `pool.acquireTimeoutMs` (15 s, tarn's `acquireTimeoutMillis`),
then `SqlTimeoutError` (504; a busy pool never marks the connection down); a statement runs at most
`statementTimeoutMs` (5 min, `requestTimeout`; mssql's own default of 15 s would cut normal work
short); a stream whose reader takes no row for `streamIdleTimeoutMs` (60 s) cancels its request
and the reader's next read throws `SqlTimeoutError` (sql-t177, sql-t178). `0` turns the statement and stream timeouts
off; tarn and tedious cannot wait forever, so `0` of the connect and acquire timeouts waits as long
as a timer can (about 24 days). tedious keeps TCP keepalive on by itself.

Driver close cancels active standalone streams before waiting for the pool to close. A waiting
reader receives `SqlUnavailableError` before the server acknowledges cancellation (sql-t366).

A statement past `statementTimeoutMs` is stopped on the server too, not only given up on: tedious
cancels its request (a TDS attention), and SQL Server ends the batch and answers. The answer is
waited for at most `cancelTimeoutMs` (5 s by default, `SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS`;
tedious's `cancelTimeout`; `0` waits as long as it takes); past it the connection is closed, which
ends the batch on the server as well. The caller gets its `SqlTimeoutError` when the server has
stopped the statement, so its locks are free by then. A rollback that cancels the running
statements of its transaction waits for them within the same bound.

A transaction whose work fails while one of its statements still runs (`Promise.all` of two
`tx.execute`) or ends while one runs: mssql refuses the rollback and the commit then
(`EREQINPROG`), and only a rollback or a commit gives the connection back. The driver cancels the
running statements, waits for them (at most `cancelTimeoutMs`) and rolls back again; when that fails too, it
closes the connection and gives it back, and the pool replaces it. The connection is never left
checked out with its locks held (sql-t181, sql-t182).

<!-- lists:start -->

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is the mssql
`Transaction` that holds it: `new mssql.Request(main.activeNative())` runs a statement in it.
Never call its `begin`, `commit` or `rollback`, and await every request before the work ends (the
rules are in the README of `@leyyo/sql`).

## Environment variables

| Key                                 | Type                 | Default    | Secret | Aliases |
| ----------------------------------- | -------------------- | ---------- | ------ | ------- |
| `SQL_MSSQL_HOST`                    | text                 | (required) |        |         |
| `SQL_MSSQL_PORT`                    | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_DATABASE`                | text                 | (required) |        |         |
| `SQL_MSSQL_USER`                    | text                 | (required) |        |         |
| `SQL_MSSQL_PASSWORD`                | text \| undefined    | (optional) | secret |         |
| `SQL_MSSQL_POOL_MIN`                | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_POOL_MAX`                | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `15000`    |        |         |
| `SQL_MSSQL_CONNECT_TIMEOUT_MS`      | integer              | `10000`    |        |         |
| `SQL_MSSQL_STATEMENT_TIMEOUT_MS`    | integer              | `300000`   |        |         |
| `SQL_MSSQL_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`    |        |         |
| `SQL_MSSQL_CANCEL_TIMEOUT_MS`       | integer              | `5000`     |        |         |
| `SQL_MSSQL_SSL`                     | boolean \| undefined | (optional) |        |         |
| `SQL_MSSQL_INSECURE_REASON`         | text \| undefined    | (optional) |        |         |
| `SQL_MSSQL_EAGER`                   | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
