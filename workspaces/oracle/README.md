<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██                                           ░██
                    ░██                                           ░██
 ░███████  ░████████░██        ░███████ ░██░████░██████  ░███████ ░██ ░███████
░██       ░██    ░██░██░██████░██    ░██░███         ░██░██    ░██░██░██    ░██
 ░███████ ░██    ░██░██       ░██    ░██░██     ░███████░██       ░██░█████████
       ░██░██   ░███░██       ░██    ░██░██    ░██   ░██░██    ░██░██░██
 ░███████  ░█████░██░██        ░███████ ░██     ░█████░██░███████ ░██ ░███████
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 oracle
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (oracledb).

# @leyyo/sql-oracle

The Oracle driver of `@leyyo/sql`, on `oracledb`. Applications import `oracledb` from
`@leyyo/sql-oracle/sdk` and never install it themselves (sql-t340).

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/sql-oracle` loads no oracledb (sql-t340). It is re-exported from the `/sdk` entry only; an application
that imported `oracledb` from `@leyyo/sql-oracle` changes the import (breaking):

```ts
import { oracledb } from '@leyyo/sql-oracle/sdk'; // was: import { oracledb } from '@leyyo/sql-oracle'
```

```ts
import { SQL_ORACLE_CONFIG, SqlOracle } from '@leyyo/sql-oracle';

const main = SqlOracle.create().configure(SQL_ORACLE_CONFIG).attach(); // SQL_ORACLE_*
const legacy = SqlOracle.create('legacy')
  .configure({ host, port: 1521, database: 'ORCLPDB1', user, password, pool: { max: 20 } })
  .native({ pool: { stmtCacheSize: 50 }, client: { configDir: '/opt/oracle/network/admin' } })
  .attach();

await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
```

| Key                                                                                 | Field                       |
| ----------------------------------------------------------------------------------- | --------------------------- |
| `SQL_ORACLE_HOST`, `_PORT`, `_DATABASE`                                             | `host`, `port`, `database`  |
| `SQL_ORACLE_CONNECT_STRING`                                                         | `connectString`             |
| `SQL_ORACLE_USER`, `SQL_ORACLE_PASSWORD`                                            | `user`, `password` (secret) |
| `SQL_ORACLE_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`, `_ACQUIRE_TIMEOUT_MS`            | `pool`                      |
| `SQL_ORACLE_CONNECT_TIMEOUT_MS`, `_STATEMENT_TIMEOUT_MS`, `_STREAM_IDLE_TIMEOUT_MS` | the timeouts                |
| `SQL_ORACLE_SSL`                                                                    | `ssl`                       |
| `SQL_ORACLE_INSECURE_REASON`                                                        | `insecure.reason`           |
| `SQL_ORACLE_LIB_DIR`                                                                | `libDir`                    |
| `SQL_ORACLE_EAGER`                                                                  | `eager`                     |

**Behaviour change (2026-12-02, common-1660):** off loopback the connection goes over TCPS with
the server's certificate and name verified, in every environment, through the transport policy
of `@leyyo/core` (`transportPolicy`). Before, the Easy Connect string was plain TCP unless `ssl`
was set.

- Without `ssl` (`SQL_ORACLE_SSL`), a host off loopback gets a `tcps://` Easy Connect string; a
  listener without TCPS then fails the connect. On loopback nothing changes: plain TCP.
- `ssl: false`, a `connectString` that is plain TCP (`host:1521/service`, `(PROTOCOL=TCP)`) or
  that turns the name check off (`ssl_server_dn_match=false`), or
  `.native({ pool: { sslServerDNMatch: false } })` off loopback is refused at attach (or when the
  config is read, at start) with `leyyo.core.transport.refused` (sql-t331). A TNS alias names no
  host (oracledb resolves it from `tnsnames.ora`), so it is not checked: give it `PROTOCOL=TCPS`
  there.
- Fix: open a TCPS listener (port 2484 by convention) and give a private CA in a wallet,
  `.native({ pool: { walletLocation } })`. Only when something else protects the path, give the
  connection an exception with its reason, `insecure: { reason }` or `SQL_ORACLE_INSECURE_REASON`,
  or trust the network once with `TRANSPORT_TRUSTED_HOSTS`. The reason is required in `staging`
  and `production`; every exception is warned about once and listed in the health output
  (`transport-exceptions`, sql-t332).

- **Mode.** Without `libDir` oracledb runs in thin mode and needs nothing installed. With it,
  oracledb loads Oracle Instant Client from that folder (thick mode), which servers before 12.1
  and some features need; the other options of `initOracleClient` go to `.native({ client })`.
  The mode belongs to the process: once a connection loads the client, every Oracle connection is
  thick and they all name the same folder; a client cannot be loaded after a thin connection
  opened.
- **When it opens.** A connection in thin mode opens on its first statement (or transaction,
  stream, batch), and the driver loads `oracledb` then. A connection in thick mode (`libDir`) is
  eager by default and opens at bootstrap: Instant Client is loaded once per process and never
  after a thin connection has opened, so it is loaded at start, before any thin connection opens
  on its first statement (sql-t311). `eager` (`SQL_ORACLE_EAGER`) of the connection, or `SQL_EAGER` for every
  connection, wins over both defaults (see "When a connection opens" of `@leyyo/sql`); a thick
  connection set to `eager: false` fails its first statement with
  `leyyo.sql.oracle.client-mode` when a thin connection opened before it.
- **Where.** `database` is the service name; the driver builds an Easy Connect string (`tcps://`
  with `ssl`, and off loopback when `ssl` is missing). A TNS alias or a full connect string goes to `connectString`, and then `host` and
  `database` are not needed; without either the connection fails when it opens.
- **Statements** take `:name` (an object) or `:1`, `:2` (an array), commit on their own, and give
  rows as objects with the column names as Oracle returns them (upper case unless quoted).
  Transactions go through `native` (oracledb's `Pool`), and `main.mapError(e)` turns its errors
  into the error classes of `@leyyo/sql`; `RAISE_APPLICATION_ERROR` keeps its own message.
- **Ids.** `insertId` of the result is the one out bind of `INSERT ... RETURNING id INTO :id`
  (sql-t410), with the bind given as oracledb's own (`import { oracledb } from
'@leyyo/sql-oracle/sdk'`):
  ```ts
  const out = { dir: oracledb.BIND_OUT, type: oracledb.NUMBER };
  const { insertId } = await main.execute(
    'INSERT INTO users (name) VALUES (:name) RETURNING id INTO :id',
    { name: 'Ada', id: out },
  );
  ```
  Several out binds, several rows or a statement without one give no `insertId`.
- **Long texts.** A string param longer than 32767 bytes (the largest `VARCHAR2` bind) is bound as
  a `CLOB` (sql-t324): oracledb would bind it as a `LONG`, which only a `LONG` column takes
  (ORA-01461), so a JSON document or a text over 32 KiB could not be written (found by the record
  stores of leyyo/entity-mono on ly-oracle, 2026-12-02). Such a param fits a `CLOB` or `JSON`
  column; a comparison with a `VARCHAR2` column never takes one that long anyway.

Timeouts (2026-11-15) are generous ceilings that only stop waiting forever; they never cut normal
work short, and `0` turns each off (sql-t229). A connection opens within `connectTimeoutMs` (10 s, the
`connect_timeout` of the Easy Connect string built from `host`; a `connectString` keeps its own); a
caller waits for a free connection at most `pool.acquireTimeoutMs` (15 s, oracledb's
`queueTimeout`, whose own default is 60 s), then `SqlTimeoutError` (504, `NJS-040`; a busy pool
never marks the connection down); a statement runs at most `statementTimeoutMs` (5 min, the
`callTimeout` of each round trip); a stream whose reader takes no row for `streamIdleTimeoutMs`
(60 s) ends and gives its connection back, and the reader's next read throws `SqlTimeoutError`
(sql-t229, sql-t230).
A statement past its `callTimeout` is `SqlTimeoutError` (504, `NJS-123`); a connection that broke,
was refused, timed out or lost contact is `SqlUnavailableError` (503, `NJS-500`, `NJS-501`,
`NJS-503`, `NJS-510`, `NJS-511`, `NJS-521`, `NJS-530`, `NJS-003`), in thin and thick mode alike.

**Behaviour change (2026-12-25):** a statement ends at `statementTimeoutMs` and at most a second also
when the server does not break it off (sql-t483): Oracle answers the break of a statement that waits
for a locked row only once it has the lock (measured on 23ai in thin mode), and the caller waited as
long as the lock was held. Its connection leaves the pool when the server lets go of it. The limit
holds for the whole statement, the reading of its rows included, not for each round trip.

A statement past its `callTimeout` is stopped on the server too: oracledb sends a break, Oracle
cancels the call (ORA-01013) and the connection serves again. Two limits remain: a PL/SQL wait
such as `DBMS_SESSION.SLEEP` ignores the break until it wakes and keeps its session so long; and the
break travels as TCP urgent data, which a proxy between the driver and the server may drop
(`disableOOB` of `.native(...)` switches to in-band breaks there). In both cases the call ends only
when the server ends it.

<!-- lists:start -->

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is the oracledb
`Connection` that holds it, for statements of an ORM that must run in it; leave `autoCommit` off
and never call its `commit`, `rollback` or `close` (the rules are in the README of `@leyyo/sql`).

## Environment variables

| Key                                  | Type                 | Default    | Secret | Aliases |
| ------------------------------------ | -------------------- | ---------- | ------ | ------- |
| `SQL_ORACLE_HOST`                    | text \| undefined    | (optional) |        |         |
| `SQL_ORACLE_PORT`                    | integer \| undefined | (optional) |        |         |
| `SQL_ORACLE_DATABASE`                | text \| undefined    | (optional) |        |         |
| `SQL_ORACLE_CONNECT_STRING`          | text \| undefined    | (optional) |        |         |
| `SQL_ORACLE_USER`                    | text                 | (required) |        |         |
| `SQL_ORACLE_PASSWORD`                | text \| undefined    | (optional) | secret |         |
| `SQL_ORACLE_POOL_MIN`                | integer \| undefined | (optional) |        |         |
| `SQL_ORACLE_POOL_MAX`                | integer \| undefined | (optional) |        |         |
| `SQL_ORACLE_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |         |
| `SQL_ORACLE_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `15000`    |        |         |
| `SQL_ORACLE_CONNECT_TIMEOUT_MS`      | integer              | `10000`    |        |         |
| `SQL_ORACLE_STATEMENT_TIMEOUT_MS`    | integer              | `300000`   |        |         |
| `SQL_ORACLE_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`    |        |         |
| `SQL_ORACLE_SSL`                     | boolean \| undefined | (optional) |        |         |
| `SQL_ORACLE_INSECURE_REASON`         | text \| undefined    | (optional) |        |         |
| `SQL_ORACLE_LIB_DIR`                 | text \| undefined    | (optional) |        |         |
| `SQL_ORACLE_EAGER`                   | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                               | Message                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `leyyo.sql.oracle.client-dir`      | Every Oracle connection of a process uses the same Instant Client folder       |
| `leyyo.sql.oracle.client-load`     | Oracle Instant Client could not be loaded from the folder                      |
| `leyyo.sql.oracle.client-mode`     | Instant Client cannot be loaded after an Oracle connection opened in thin mode |
| `leyyo.sql.oracle.missing-connect` | An Oracle connection needs host and database, or connectString                 |

## Literals

The package defines no literals.

<!-- lists:end -->
