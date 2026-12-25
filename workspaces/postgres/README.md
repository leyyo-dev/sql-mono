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

                                ░██
                                ░██
░████████  ░███████  ░███████░████████░████████░██░████░███████  ░███████
░██    ░██░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██░██
░██    ░██░██    ░██ ░███████   ░██  ░██    ░██░██    ░█████████ ░███████
░███   ░██░██    ░██       ░██  ░██  ░██   ░███░██    ░██              ░██
░██░█████  ░███████  ░███████    ░████░█████░██░██     ░███████  ░███████
░██                                         ░██
░██                                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 postgres
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/sql-postgres

The PostgreSQL driver of `@leyyo/sql`, on `pg`. Applications import `pg` from
`@leyyo/sql-postgres/sdk` and never install it themselves (sql-t337).

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/sql-postgres` loads no pg (sql-t337). It is re-exported from the `/sdk` entry only; an application that
imported `pg` from `@leyyo/sql-postgres` changes the import (breaking):

```ts
import { pg } from '@leyyo/sql-postgres/sdk'; // was: import { pg } from '@leyyo/sql-postgres'
```

```ts
import { readFileSync } from 'node:fs';
import { SQL_POSTGRES_CONFIG, SqlPostgres } from '@leyyo/sql-postgres';

const main = SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // SQL_POSTGRES_*
const reports = SqlPostgres.create('reports')
  .configure({ host, port: 5432, database, user, password, pool: { max: 20 }, ssl: true })
  // pg's own pool options: a server signed by a private CA is verified against that CA
  .native({ ssl: { ca: readFileSync('/etc/ssl/certs/db-ca.pem', 'utf8') } })
  .attach();

await main.execute('UPDATE users SET name = $2 WHERE id = $1', [7, 'Ada']);
```

| Key                                                                        | Field                 |
| -------------------------------------------------------------------------- | --------------------- |
| `SQL_POSTGRES_HOST`, `PGHOST`                                              | `host`                |
| `SQL_POSTGRES_PORT`, `PGPORT`                                              | `port`                |
| `SQL_POSTGRES_DATABASE`, `PGDATABASE`                                      | `database`            |
| `SQL_POSTGRES_USER`, `PGUSER`                                              | `user`                |
| `SQL_POSTGRES_PASSWORD`                                                    | `password` (secret)   |
| `SQL_POSTGRES_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`, `_ACQUIRE_TIMEOUT_MS` | `pool`                |
| `SQL_POSTGRES_CONNECT_TIMEOUT_MS`                                          | `connectTimeoutMs`    |
| `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`                                        | `statementTimeoutMs`  |
| `SQL_POSTGRES_STREAM_IDLE_TIMEOUT_MS`                                      | `streamIdleTimeoutMs` |
| `SQL_POSTGRES_SSL`                                                         | `ssl`                 |
| `SQL_POSTGRES_INSECURE_REASON`                                             | `insecure.reason`     |
| `SQL_POSTGRES_EAGER`                                                       | `eager`               |

**Behaviour change (2026-12-02, common-1660):** TLS is on by default off loopback, with the
server's certificate verified, in every environment, through the transport policy of
`@leyyo/core` (`transportPolicy`). Before, TLS was off unless `ssl` was set.

- Without `ssl` (`SQL_POSTGRES_SSL`), a host off loopback gets `ssl: true` (or the `ssl` of
  `.native(...)`); a server without TLS then fails the connect. On loopback (`localhost`,
  `127.0.0.1`, `::1`, a Unix socket) nothing changes: no TLS setting, so pg's `PGSSLMODE` decides.
- `ssl: false` or `.native({ ssl: { rejectUnauthorized: false } })` off loopback is refused at
  attach (or when the config is read, at start) with `leyyo.core.transport.refused` (sql-t321).
- Fix: turn TLS on at the server and give its CA, `.native({ ssl: { ca } })`, never
  `rejectUnauthorized: false`. Only when something else protects the path (a service mesh doing
  mTLS, a legacy server on a closed network), give the connection an exception with its reason,
  `.configure({ ..., ssl: false, insecure: { reason: 'mTLS by the mesh' } })` or
  `SQL_POSTGRES_INSECURE_REASON`. The reason is required in `staging` and `production`; every
  exception is warned about once and listed in the health output (`transport-exceptions`,
  sql-t322).
- The report names the host pg really reaches. An empty `host` (`SQL_POSTGRES_HOST=`) is given
  to pg as `localhost` and checked on loopback; it never falls through to pg's `PGHOST`
  (sql-t334). A `connectionString` of `.native(...)` is checked by its own host and port, not by
  the options', as pg connects there: the `host` and `port` query parameters win over the URL's, a
  string that starts with `/` or `socket:` is a socket folder (loopback), and a URL without a host
  (`postgres://app@/app`) is refused with `leyyo.core.transport.invalid` (sql-t335).
- A connection string that sets TLS itself (`sslmode`, `ssl`, `sslcert`, `sslkey`,
  `sslrootcert`, `sslpassword`, `uselibpqcompat`) is refused with
  `leyyo.sql.postgres.connection-string-tls`: pg lets them win over the `ssl` option, so the report
  would judge TLS that pg does not use. Give TLS through `ssl` and `.native({ ssl })` (sql-t390).

pg's own variables are aliases of the keys (`SQL_POSTGRES_HOST` wins); the password has none,
since secrets never move through aliases (sql-t350). A connection named `reports` reads
`SQL_POSTGRES_REPORTS_*`, without aliases.

The connection opens on its first statement (or transaction, stream, batch), and the driver loads
`pg` then; its config is still checked at start. `eager: true` (`SQL_POSTGRES_EAGER`, or `SQL_EAGER`
for every connection) opens it at bootstrap (see "When a connection opens" of `@leyyo/sql`).

A driver built on this one (the PostgreSQL drivers of search, vector, pubsub, ...) forks
`SqlPostgresConfig` under its own prefix with `SQL_POSTGRES` as the fallback: a key of the fork
that is not set, `_EAGER` among them, is read from `SQL_POSTGRES_*` (except the password, a secret
that never falls back), and the fork's own key wins (sql-t312, sql-t350). So `SQL_POSTGRES_EAGER=true` makes such a
driver's connection eager too, unless its own `_EAGER` says otherwise.

Parameters are positional (`$1`, `$2`, ...). `native` is pg's `Pool`; transactions and streams go
through it (`main.native.connect()`), and `main.mapError(e)` turns its errors into the error
classes of `@leyyo/sql`. Where `.native(...)` and the options set the same thing, the options win
and a warning is logged.

Timeouts (2026-11-15) are generous ceilings that only stop waiting forever; they never cut normal
work short, and `0` turns each off (sql-t251). A client opens within `connectTimeoutMs` (10 s, pg's
`connectionTimeoutMillis`); a caller waits for a free client at most `pool.acquireTimeoutMs` (15 s;
pg's pool also ends that wait at `connectTimeoutMs`, it has one timer for both), then
`SqlTimeoutError` (504; a busy pool never marks the connection down); a statement runs at most
`statementTimeoutMs` (5 min, `statement_timeout`; `0` leaves the server's setting); a stream whose
reader takes no row for `streamIdleTimeoutMs` (60 s) ends, and the reader's next read throws
`SqlTimeoutError` (sql-t251, sql-t252). Ending a standalone stream early rolls back
its cursor's transaction and gives the client back; a server that does not answer the ROLLBACK
within 1 s costs the client, which is discarded with its socket (sql-t364, sql-t372).
TCP keepalive is on (`keepAlive`, first asked after 10 s), so a peer that died
while a client was idle is found. `.native(...)` may set pg's own values; the options win.

A statement past `statementTimeoutMs` is stopped by the server itself: the limit is the session's
`statement_timeout`, sent when a client connects, so PostgreSQL cancels the statement (`57014`,
`SqlTimeoutError`) and frees its locks. A cursor's `FETCH` of a stream has the same limit.
**Behaviour change (2026-12-25):** a server that fell silent (a frozen host, a network that drops
packets) ends nothing, so the driver itself gives up 10 s after `statementTimeoutMs` (pg's
`query_timeout`): `SqlTimeoutError`, and the client is discarded with its socket (sql-t477). Before,
such calls waited without end and used up the pool. A transaction that raises its own
`statement_timeout` through the driver (`SET LOCAL statement_timeout = 0` in a migration, before a
long index build) raises the driver's wait with it, until it ends (sql-t491).

<!-- lists:start -->

## Notifications

`listen(channel, onMessage, { onLost? })` holds one client of the pool (it counts against
`max`) and calls `onMessage(payload)` for every `NOTIFY` on the channel; it returns
`{ channel, stop() }`. A channel that is not a plain identifier is
`leyyo.sql.postgres.invalid-channel`. A broken client calls `onLost` once and is dropped: the
driver does not reconnect, the caller listens again. `stop()` runs `UNLISTEN` (at most 1 s) and
gives the client back; closing the database stops every listener first.

```ts
const listener = await db.listen('leyyo_outbox', (payload) => wake(payload));
await listener.stop();
```

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is the pg
`PoolClient` that holds it, for statements of an ORM that must run in it; never `release()` it or
send it `COMMIT` or `ROLLBACK` (the rules are in the README of `@leyyo/sql`).

## Environment variables

| Key                                    | Type                 | Default    | Secret | Aliases      |
| -------------------------------------- | -------------------- | ---------- | ------ | ------------ |
| `SQL_POSTGRES_HOST`                    | text                 | (required) |        | `PGHOST`     |
| `SQL_POSTGRES_PORT`                    | integer \| undefined | (optional) |        | `PGPORT`     |
| `SQL_POSTGRES_DATABASE`                | text                 | (required) |        | `PGDATABASE` |
| `SQL_POSTGRES_USER`                    | text                 | (required) |        | `PGUSER`     |
| `SQL_POSTGRES_PASSWORD`                | text \| undefined    | (optional) | secret |              |
| `SQL_POSTGRES_POOL_MIN`                | integer \| undefined | (optional) |        |              |
| `SQL_POSTGRES_POOL_MAX`                | integer \| undefined | (optional) |        |              |
| `SQL_POSTGRES_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |              |
| `SQL_POSTGRES_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `15000`    |        |              |
| `SQL_POSTGRES_CONNECT_TIMEOUT_MS`      | integer              | `10000`    |        |              |
| `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`    | integer              | `300000`   |        |              |
| `SQL_POSTGRES_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`    |        |              |
| `SQL_POSTGRES_SSL`                     | boolean \| undefined | (optional) |        |              |
| `SQL_POSTGRES_INSECURE_REASON`         | text \| undefined    | (optional) |        |              |
| `SQL_POSTGRES_EAGER`                   | boolean \| undefined | (optional) |        |              |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                       | Message                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| `leyyo.sql.postgres.connection-string-tls` | The connectionString of .native(...) of the SQL connection "\<name>" sets TLS itself |
| `leyyo.sql.postgres.invalid-channel`       | The channel \<channel> is not a plain lowercase identifier                           |
| `leyyo.sql.postgres.named-params`          | PostgreSQL takes positional parameters ($1, $2, ...) as an array                     |

## Literals

The package defines no literals.

<!-- lists:end -->
