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

    ░████░██                 ░██       ░██              ░██
   ░██                       ░██                        ░██
░████████░██░██░████░███████ ░████████ ░██░██░████░████████
   ░██   ░██░███   ░██    ░██░██    ░██░██░███   ░██    ░██
   ░██   ░██░██    ░█████████░██    ░██░██░██    ░██    ░██
   ░██   ░██░██    ░██       ░███   ░██░██░██    ░██   ░███
   ░██   ░██░██     ░███████ ░██░█████ ░██░██     ░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 firebird
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (node-firebird).

# @leyyo/sql-firebird

The Firebird driver of `@leyyo/sql`, on `node-firebird`: the wire protocol in pure JavaScript, so
nothing is installed on the machine (no `fbclient`). Firebird 4 or later (statement timeouts, the
batch API); tested on Firebird 5 (`ly-firebird`). Applications import `node-firebird` from
`@leyyo/sql-firebird/sdk` and never install it themselves (sql-t395).

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/sql-firebird` loads no node-firebird (sql-t395).

```ts
import { SQL_FIREBIRD_CONFIG, SqlFirebird } from '@leyyo/sql-firebird';

const main = SqlFirebird.create().configure(SQL_FIREBIRD_CONFIG).attach(); // SQL_FIREBIRD_*
const legacy = SqlFirebird.create('legacy')
  .configure({ host: '127.0.0.1', database: 'legacy.fdb', user, password, pool: { max: 20 } })
  .native({ role: 'READER' }) // node-firebird's own options
  .attach();

await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
await main.execute('UPDATE users SET name = ? WHERE id = ?', ['Ada', 7]);
```

| Key                                                                        | Field                 |
| -------------------------------------------------------------------------- | --------------------- |
| `SQL_FIREBIRD_HOST`, `FIREBIRD_HOST`                                       | `host`                |
| `SQL_FIREBIRD_PORT`, `FIREBIRD_PORT`                                       | `port` (3050)         |
| `SQL_FIREBIRD_DATABASE`, `FIREBIRD_DATABASE`                               | `database`            |
| `SQL_FIREBIRD_USER`, `ISC_USER`                                            | `user`                |
| `SQL_FIREBIRD_PASSWORD`                                                    | `password` (secret)   |
| `SQL_FIREBIRD_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`, `_ACQUIRE_TIMEOUT_MS` | `pool`                |
| `SQL_FIREBIRD_CONNECT_TIMEOUT_MS`                                          | `connectTimeoutMs`    |
| `SQL_FIREBIRD_STATEMENT_TIMEOUT_MS`                                        | `statementTimeoutMs`  |
| `SQL_FIREBIRD_STREAM_IDLE_TIMEOUT_MS`                                      | `streamIdleTimeoutMs` |
| `SQL_FIREBIRD_SSL`                                                         | `ssl` (wire crypt)    |
| `SQL_FIREBIRD_INSECURE_REASON`                                             | `insecure.reason`     |
| `SQL_FIREBIRD_EAGER`                                                       | `eager`               |

node-firebird's own variables are aliases of the keys (`SQL_FIREBIRD_HOST` wins); the password
has none: secrets move through no alias. The driver gives node-firebird the host, port,
database and user itself, so the variables of the process count for none of them (sql-t402);
a connection without a password lets node-firebird read `ISC_PASSWORD` (as pg reads `PGPASSWORD`),
and one without a `role` of `.native(...)` its `FIREBIRD_ROLE`. A connection named `reports` reads
`SQL_FIREBIRD_REPORTS_*`, without aliases.

- **Where.** `database` is the path of the database file on the server, or its alias
  (`databases.conf`); a name without a folder is looked up in the folders of the server's
  `DatabaseAccess = Restrict ...` (as on `ly-firebird`).
- **Statements** take `?` (an array) or `:name` (an object; node-firebird rewrites the names to
  `?`, sql-t403), commit on their own, and give rows as objects with the column names as Firebird
  returns them (upper case unless quoted, as in Oracle: `SELECT id AS "id"`; `lowercase_keys` or
  `transformKeys` of `.native(...)` change that). An array keeps the `:variable` of an
  `EXECUTE BLOCK` as it is. A statement that returns one row (`INSERT ... RETURNING id`,
  `EXECUTE PROCEDURE`) gives it as the one row of `rows`. Firebird tells no id of an inserted row
  without `RETURNING`, so `insertId` is never set (sql-t403).
- **Transactions** run on one connection of the pool. Firebird has no dirty reads:
  `read-uncommitted` runs as read committed with `rec_version` (the newest committed version,
  without waiting), `read-committed` as read committed, `repeatable-read` as `SNAPSHOT`, and
  `serializable` as `SNAPSHOT TABLE STABILITY`, which locks the tables it touches until it ends.
  `isReadOnly` is Firebird's `READ ONLY`, which refuses writes (sql-t38, sql-t405). Savepoints are
  the standard `SAVEPOINT`, `RELEASE SAVEPOINT` and `ROLLBACK TO SAVEPOINT` (sql-t392).
- **Batches** go through Firebird's batch API (Firebird 4), stopped at the first set that fails,
  whose error is thrown, so the transaction is rolled back: all or none (sql-t36). Sets of `:name`
  objects are bound by position through node-firebird's own rewrite (sql-t405).
- **Streams** read through a cursor (`queryStream`), fetching the next rows when the reader took
  the last ones; a standalone stream runs on a connection of its own. Breaking off releases the
  statement and gives the connection back; one whose statement is not released within 1 s is
  discarded with its socket (sql-t37).

## Wire encryption, not TLS

Firebird has no TLS. Its wire encryption (`WireCrypt`, ChaCha or Arc4) is keyed by the login
(SRP), and no certificate tells the client which server it reached, so the transport policy of
`@leyyo/core` counts it as `unverified` (`opportunistic` when only offered, `none` when off):

- `ssl` (`SQL_FIREBIRD_SSL`) is the wire encryption: `true` requires it, `false` turns it off.
  Without it, it is required off loopback and taken when the server offers it on loopback
  (`127.0.0.1`, `localhost`, `::1`, a `socketPath` of `.native(...)`); `wireCrypt` of
  `.native(...)` decides when `ssl` is missing (sql-t402).
- Off loopback every Firebird connection is refused at attach (or when the config is read, at
  start) with `leyyo.core.transport.refused`, with or without the encryption (sql-t400). Give it an
  exception with its reason, `insecure: { reason }` or `SQL_FIREBIRD_INSECURE_REASON` (a closed
  network, a tunnel, a service mesh doing mTLS), or trust the network once with
  `TRANSPORT_TRUSTED_HOSTS`. The reason is required in `staging` and `production`; every exception
  is warned about once and listed in the health output (`transport-exceptions`, sql-t401). Keep
  `ssl` on with the exception: the encryption still hides the traffic from a passive reader.
- The login is SRP only (`Srp512`, `Srp384`, `Srp256`, `Srp`; sql-t409). node-firebird would
  also take `Legacy_Auth`, which sends the DES hash of the password before the encryption starts,
  so anything that answers in the server's place could ask for it and crack it. An account that
  still has only a legacy password needs `authPlugins` of `.native(...)` naming `Legacy_Auth`; move
  it to SRP instead.
- The cipher is the strongest both sides know: ChaCha64, then ChaCha, then Arc4 (node-firebird's
  order; Firebird 4 and later offer ChaCha). `wireCryptPlugin` of `.native(...)` narrows it.
- SRP keys the encryption with the password, so a reader without it sees nothing; but node-firebird
  does not check the server's proof, and a host that only pretends to be the server receives the
  client's proof and can guess the password offline. A strong password matters here, as it does
  not with TLS.

## Timeouts and errors

Timeouts are generous ceilings that only stop waiting forever; they never cut normal work short,
and `0` turns each off (sql-t402). A connection opens within `connectTimeoutMs` (10 s,
node-firebird's `connectTimeout`); a caller waits for a free connection at most
`pool.acquireTimeoutMs` (15 s, `queueTimeoutMillis`; node-firebird waits forever by default), then
`SqlTimeoutError` (504, `FIREBIRD_QUEUE_TIMEOUT`; a busy pool never marks the connection down); a
statement runs at most `statementTimeoutMs` (5 min), a timeout Firebird itself keeps: it cancels
the statement (`Statement level timeout expired`, `SqlTimeoutError`) and the connection serves
again (sql-t404); a stream whose reader takes no row for `streamIdleTimeoutMs` (60 s) ends and
gives its connection back. TCP keepalive is node-firebird's default.

Errors are mapped by Firebird's code (`gdscode`, the first of the status vector) (sql-t396):

| Firebird                                                                    | Class                    |
| --------------------------------------------------------------------------- | ------------------------ |
| a PRIMARY KEY or UNIQUE constraint, a unique index                          | `SqlDuplicateError`      |
| a FOREIGN KEY or CHECK constraint, a NULL into NOT NULL, a domain check     | `SqlIntegrityError`      |
| a deadlock or update conflict, a lock conflict or lock wait timeout         | `SqlDeadlockError`       |
| an `EXCEPTION` of PSQL (its own message, sql-t397)                          | `SqlRaisedError`         |
| a wrong user or password                                                    | `SqlAuthenticationError` |
| a cancelled statement, a statement timeout, the pool's queue timeout        | `SqlTimeoutError`        |
| a lost or refused connection, a shut down attachment or database            | `SqlUnavailableError`    |
| out of memory, too many handles                                             | `SqlQuotaError`          |
| syntax, an unknown table or column, a conversion, a write in a read-only tx | `SqlQueryError`          |

A statement outside a transaction runs in a transaction of its own, committed when it ends; a
failed statement or commit is rolled back before its connection goes back to the pool (sql-t452).
Firebird never waits for a change of its system tables: a schema statement run while another
transaction changes the schema, also of another table, fails at once with an update conflict.
Outside a transaction the driver runs such a statement (`CREATE`, `RECREATE`, `ALTER`, `DROP`,
`COMMENT ON`, `GRANT`, `REVOKE`) again, up to 4 times after short waits, since the refused
statement changed nothing; after them, and for every other statement, an `EXECUTE BLOCK` and a
statement in a transaction, the conflict is `SqlDeadlockError` (sql-t451, sql-t453).

A taken key names its constraint (`INTEG_4` for one Firebird named), its table and its columns,
read from `Problematic key value is ("NAME" = ...)` of the message, in lower case when Firebird
wrote them in capitals; never the values (sql-t283, sql-t398). `.uniques(...)` wins over them. A
connection that broke while a statement ran (Firebird's network codes, `ECONNRESET`, `EPIPE`)
gives `isAmbiguous: true`: the statement may have been done (sql-t399).

`native` is node-firebird's pool (`ConnectionPool`); `main.mapError(e)` turns its errors into the
error classes of `@leyyo/sql`. Where `.native(...)` and the options set the same thing, the options
win and a warning is logged.

<!-- lists:start -->

Inside a transaction (`transaction(...)`, `@Transactional`) `main.activeNative()` is the
node-firebird `Transaction` that holds it: its `query` and `execute` run in the transaction. Never
call its `commit` or `rollback` (the rules are in the README of `@leyyo/sql`).

## Environment variables

| Key                                    | Type                 | Default    | Secret | Aliases             |
| -------------------------------------- | -------------------- | ---------- | ------ | ------------------- |
| `SQL_FIREBIRD_HOST`                    | text                 | (required) |        | `FIREBIRD_HOST`     |
| `SQL_FIREBIRD_PORT`                    | integer \| undefined | (optional) |        | `FIREBIRD_PORT`     |
| `SQL_FIREBIRD_DATABASE`                | text                 | (required) |        | `FIREBIRD_DATABASE` |
| `SQL_FIREBIRD_USER`                    | text                 | (required) |        | `ISC_USER`          |
| `SQL_FIREBIRD_PASSWORD`                | text \| undefined    | (optional) | secret |                     |
| `SQL_FIREBIRD_POOL_MIN`                | integer \| undefined | (optional) |        |                     |
| `SQL_FIREBIRD_POOL_MAX`                | integer \| undefined | (optional) |        |                     |
| `SQL_FIREBIRD_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |                     |
| `SQL_FIREBIRD_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `15000`    |        |                     |
| `SQL_FIREBIRD_CONNECT_TIMEOUT_MS`      | integer              | `10000`    |        |                     |
| `SQL_FIREBIRD_STATEMENT_TIMEOUT_MS`    | integer              | `300000`   |        |                     |
| `SQL_FIREBIRD_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`    |        |                     |
| `SQL_FIREBIRD_SSL`                     | boolean \| undefined | (optional) |        |                     |
| `SQL_FIREBIRD_INSECURE_REASON`         | text \| undefined    | (optional) |        |                     |
| `SQL_FIREBIRD_EAGER`                   | boolean \| undefined | (optional) |        |                     |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
