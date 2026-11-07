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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-oracle

The Oracle driver of `@leyyo/sql`, on `oracledb`. Applications import `oracledb` from here and
never install it themselves.

```ts
import { SQL_ORACLE_CONFIG, SqlOracle } from '@leyyo/sql-oracle';

const main = SqlOracle.create().configure(SQL_ORACLE_CONFIG).attach(); // SQL_ORACLE_*
const legacy = SqlOracle.create('legacy')
  .configure({ host, port: 1521, database: 'ORCLPDB1', user, password, pool: { max: 20 } })
  .native({ pool: { stmtCacheSize: 50 }, client: { configDir: '/opt/oracle/network/admin' } })
  .attach();

await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
```

| Key                                                      | Field                       |
| -------------------------------------------------------- | --------------------------- |
| `SQL_ORACLE_HOST`, `_PORT`, `_DATABASE`                  | `host`, `port`, `database`  |
| `SQL_ORACLE_CONNECT_STRING`                              | `connectString`             |
| `SQL_ORACLE_USER`, `SQL_ORACLE_PASSWORD`                 | `user`, `password` (secret) |
| `SQL_ORACLE_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS`        | `pool`                      |
| `SQL_ORACLE_CONNECT_TIMEOUT_MS`, `_STATEMENT_TIMEOUT_MS` | the timeouts                |
| `SQL_ORACLE_SSL`                                         | `ssl`                       |
| `SQL_ORACLE_LIB_DIR`                                     | `libDir`                    |

- **Mode.** Without `libDir` oracledb runs in thin mode and needs nothing installed. With it,
  oracledb loads Oracle Instant Client from that folder (thick mode), which servers before 12.1
  and some features need; the other options of `initOracleClient` go to `.native({ client })`.
  The mode belongs to the process: once a connection loads the client, every Oracle connection is
  thick and they all name the same folder; a client cannot be loaded after a thin connection
  opened.
- **Where.** `database` is the service name; the driver builds an Easy Connect string (`tcps://`
  with `ssl`). A TNS alias or a full connect string goes to `connectString`, and then `host` and
  `database` are not needed; without either the connection fails at bootstrap.
- **Statements** take `:name` (an object) or `:1`, `:2` (an array), commit on their own, and give
  rows as objects with the column names as Oracle returns them (upper case unless quoted).
  Transactions go through `native` (oracledb's `Pool`), and `main.mapError(e)` turns its errors
  into the error classes of `@leyyo/sql`; `RAISE_APPLICATION_ERROR` keeps its own message.
