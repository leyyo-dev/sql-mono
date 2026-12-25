<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██                                                    ░██
                    ░██                                                    ░██
 ░███████  ░████████░██       ░█████████████ ░██    ░██ ░███████  ░████████░██
░██       ░██    ░██░██░██████░██   ░██   ░██░██    ░██░██       ░██    ░██░██
 ░███████ ░██    ░██░██       ░██   ░██   ░██░██    ░██ ░███████ ░██    ░██░██
       ░██░██   ░███░██       ░██   ░██   ░██░██   ░███       ░██░██   ░███░██
 ░███████  ░█████░██░██       ░██   ░██   ░██ ░█████░██ ░███████  ░█████░██░██
                 ░██                                ░██                 ░██
                 ░██                          ░███████                  ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 mysql
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/sql-mysql

The MySQL (and MariaDB) driver of `@leyyo/sql`, on `mysql2`. Applications import `mysql` (the promise API of mysql2) from
`@leyyo/sql-mysql/sdk` and never install it themselves (sql-t338).

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/sql-mysql` loads no mysql2 (sql-t338). It is re-exported from the `/sdk` entry only; an application
that imported `mysql` from `@leyyo/sql-mysql` changes the import (breaking):

```ts
import { mysql } from '@leyyo/sql-mysql/sdk'; // was: import { mysql } from '@leyyo/sql-mysql'
```

```ts
import { readFileSync } from 'node:fs';
import { SQL_MYSQL_CONFIG, SqlMysql } from '@leyyo/sql-mysql';

const main = SqlMysql.create()
  .configure(SQL_MYSQL_CONFIG) // SQL_MYSQL_*
  // mysql2's own pool options: a server signed by a private CA is verified against that CA
  .native({ ssl: { ca: readFileSync('/etc/ssl/certs/db-ca.pem', 'utf8') }, timezone: 'Z' })
  .attach();

await main.execute('UPDATE users SET name = ? WHERE id = ?', ['Ada', 7]);
await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
```

| Key                                                                     | Field                 |
| ----------------------------------------------------------------------- | --------------------- |
| `SQL_MYSQL_HOST`                                                        | `host`                |
| `SQL_MYSQL_PORT`                                                        | `port`                |
| `SQL_MYSQL_DATABASE`                                                    | `database`            |
| `SQL_MYSQL_USER`                                                        | `user`                |
| `SQL_MYSQL_PASSWORD`                                                    | `password` (secret)   |
| `SQL_MYSQL_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`, `_ACQUIRE_TIMEOUT_MS` | `pool`                |
| `SQL_MYSQL_CONNECT_TIMEOUT_MS`                                          | `connectTimeoutMs`    |
| `SQL_MYSQL_STATEMENT_TIMEOUT_MS`                                        | `statementTimeoutMs`  |
| `SQL_MYSQL_STREAM_IDLE_TIMEOUT_MS`                                      | `streamIdleTimeoutMs` |
| `SQL_MYSQL_KILL_TIMEOUT_MS`                                             | `killTimeoutMs`       |
| `SQL_MYSQL_SSL`                                                         | `ssl`                 |
| `SQL_MYSQL_INSECURE_REASON`                                             | `insecure.reason`     |
| `SQL_MYSQL_EAGER`                                                       | `eager`               |

**Behaviour change (2026-12-02, common-1660):** TLS is on by default off loopback, with the
server's certificate verified, in every environment, through the transport policy of
`@leyyo/core` (`transportPolicy`). Before, TLS was off unless `ssl` was set.

- Without `ssl` (`SQL_MYSQL_SSL`), a host off loopback gets mysql2's `ssl: {}` (or the `ssl` of
  `.native(...)`), which verifies the certificate; a server without TLS then fails the connect.
  On loopback (`localhost`, `127.0.0.1`, `::1`) nothing changes: no TLS setting.
- `ssl: false` or `.native({ ssl: { rejectUnauthorized: false } })` off loopback is refused at
  attach (or when the config is read, at start) with `leyyo.core.transport.refused` (sql-t325).
- Fix: turn TLS on at the server and give its CA, `.native({ ssl: { ca } })`, never
  `rejectUnauthorized: false`. Only when something else protects the path (a service mesh doing
  mTLS, a legacy server on a closed network), give the connection an exception with its reason,
  `.configure({ ..., ssl: false, insecure: { reason: 'mTLS by the mesh' } })` or
  `SQL_MYSQL_INSECURE_REASON`, or trust the network once with `TRANSPORT_TRUSTED_HOSTS`. The
  reason is required in `staging` and `production`; every exception is warned about once and
  listed in the health output (`transport-exceptions`, sql-t326).

mysql2 reads no environment variable of its own, so the keys have no aliases. The options are
the same without a config: `.configure({ host, port: 3306, database, user, password })`.

The connection opens on its first statement (or transaction, stream, batch), and the driver loads
`mysql2` then; its config is still checked at start. `eager: true` (`SQL_MYSQL_EAGER`, or
`SQL_EAGER` for every connection) opens it at bootstrap (see "When a connection opens" of
`@leyyo/sql`).

Parameters are `?` (an array) or `:name` (an object; `namedPlaceholders` is on unless
`.native(...)` turns it off). `native` is mysql2's promise `Pool`; transactions go through it
(`main.native.getConnection()`), and `main.mapError(e)` turns its errors into the error classes of
`@leyyo/sql`. `pool.min` is mysql2's `maxIdle`, `statementTimeoutMs` the `timeout` of every
`execute`; a `stream` gets it only until its statement answers, never while the reader takes the
rows (sql-t197). Where `.native(...)` and the options set the same thing, the options win and a warning
is logged.

Timeouts (2026-11-15) are generous ceilings that only stop waiting forever; they never cut normal
work short, and `0` turns each off (sql-t197, sql-t199). A connection opens within `connectTimeoutMs` (10 s, mysql2's
`connectTimeout`); a caller waits for a free connection at most `pool.acquireTimeoutMs` (15 s;
mysql2's pool has no such timeout and would queue forever, so the driver bounds the wait, and a
connection that comes after it gave up goes back at once), then `SqlTimeoutError` (504; a busy
pool never marks the connection down); a statement runs at most `statementTimeoutMs` (5 min, the
`timeout` of the query, counted on the client); a stream whose reader takes no row for
`streamIdleTimeoutMs` (60 s) ends, its connection is closed, and the reader's next read throws
`SqlTimeoutError` (sql-t199, sql-t201). TCP keepalive is on (`enableKeepAlive`).

A statement past `statementTimeoutMs` would keep running on the server, since mysql2 only gives up
on it: its connection is destroyed, never given back to the pool, and the statement is stopped with
`KILL CONNECTION` from a connection opened for it (`killQuery(threadId)`, within `killTimeoutMs`, 5 s
by default (`SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS`), for the connect and again for the statement; `0`
sets no limit; the caller gets its `SqlTimeoutError` at once and never waits for it; sql-t205, sql-t208). A kill that fails is logged as a warning.

**Behaviour change (2026-12-25):** `killQuery` looks at the thread first: ids are counted per
server, and after a failover or behind a balancer the new connection may reach another server,
where the id is somebody else's. Every connection of a pool therefore tells the server whose it is
when it logs in (the connect attribute `leyyo_pool`, no statement more), and only a thread of the
same pool is stopped (sql-t494, sql-t495, sql-t499, sql-t500). Where the server keeps no attributes
(performance schema off, the default of MariaDB and of small managed servers), or the two connections
reach it from different addresses, the thread must have
run its statement for as long, so a procedure of many short steps runs on there. Behind a proxy that
gives ids of its own nothing is stopped. The whole connection is ended, no longer only its statement
(`KILL QUERY`), which ended just the current step of a stored procedure. A statement that was not
stopped is logged as a warning. The
user needs the right to kill its own threads, which every MySQL user has (`PROCESS` or
`CONNECTION_ADMIN` only for the threads of others).

**Behaviour change (2026-12-25):** a deadlock (error 1213) rolls back the whole transaction on the
server. Work that catches the `SqlDeadlockError` and goes on gets it again from every later
statement and from the commit (sql-t503); before, those statements were committed one by one, without
the ones before the deadlock. A lock wait that timed out (1205) undoes only its own statement.
knex, Kysely and the ORMs that join the transaction take part. A statement you run yourself on
`activeNative()` does not: after a 1213 there, throw it out of the work (or call
`noteDeadlock(connection, e)` with mysql2's callback connection).

<!-- lists:start -->

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is the mysql2
`PoolConnection` that holds it, for statements of an ORM that must run in it; never commit, roll
back, release or destroy it, and run no DDL on it (MySQL commits by itself then). The rules are in
the README of `@leyyo/sql`.

## Environment variables

| Key                                 | Type                 | Default    | Secret | Aliases |
| ----------------------------------- | -------------------- | ---------- | ------ | ------- |
| `SQL_MYSQL_HOST`                    | text                 | (required) |        |         |
| `SQL_MYSQL_PORT`                    | integer \| undefined | (optional) |        |         |
| `SQL_MYSQL_DATABASE`                | text                 | (required) |        |         |
| `SQL_MYSQL_USER`                    | text                 | (required) |        |         |
| `SQL_MYSQL_PASSWORD`                | text \| undefined    | (optional) | secret |         |
| `SQL_MYSQL_POOL_MIN`                | integer \| undefined | (optional) |        |         |
| `SQL_MYSQL_POOL_MAX`                | integer \| undefined | (optional) |        |         |
| `SQL_MYSQL_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |         |
| `SQL_MYSQL_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `15000`    |        |         |
| `SQL_MYSQL_CONNECT_TIMEOUT_MS`      | integer              | `10000`    |        |         |
| `SQL_MYSQL_STATEMENT_TIMEOUT_MS`    | integer              | `300000`   |        |         |
| `SQL_MYSQL_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`    |        |         |
| `SQL_MYSQL_KILL_TIMEOUT_MS`         | integer              | `5000`     |        |         |
| `SQL_MYSQL_SSL`                     | boolean \| undefined | (optional) |        |         |
| `SQL_MYSQL_INSECURE_REASON`         | text \| undefined    | (optional) |        |         |
| `SQL_MYSQL_EAGER`                   | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
