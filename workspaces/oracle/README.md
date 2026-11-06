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
import { OracleDatabase } from '@leyyo/sql-oracle';

const main = OracleDatabase.create()
  .sql({ host, port: 1521, database: 'ORCLPDB1', user, password, pool: { max: 20 } })
  .instantClient({ libDir: '/opt/oracle/instantclient_23_9' }) // optional: thick mode
  .attach();

await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
```

- **Mode.** Without `.instantClient(...)` oracledb runs in thin mode and needs nothing installed.
  With it, oracledb loads Oracle Instant Client from `libDir` (thick mode), which servers before
  12.1 and some features need. The mode belongs to the process: once a connection loads the
  client, every Oracle connection is thick and they all name the same folder; a client cannot be
  loaded after a thin connection opened.
- **Where.** `database` is the service name; `.sql(...)` builds an Easy Connect string (`tcps://`
  with `ssl`). A TNS alias or a full connect string goes to `.oracle({ connectString })`, and then
  `host` and `database` are not needed.
- **Statements** take `:name` (an object) or `:1`, `:2` (an array), commit on their own, and give
  rows as objects with the column names as Oracle returns them (upper case unless quoted).
  Transactions go through `native` (oracledb's `Pool`), and `main.mapError(e)` turns its errors
  into the error classes of `@leyyo/sql`; `RAISE_APPLICATION_ERROR` keeps its own message.
