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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-mysql

The MySQL (and MariaDB) driver of `@leyyo/sql`, on `mysql2`. Applications import `mysql` (the
promise API of mysql2) from here and never install it themselves.

```ts
import { MysqlDatabase } from '@leyyo/sql-mysql';

const main = MysqlDatabase.create()
  .sql({ host, port: 3306, database, user, password, pool: { max: 20 }, ssl: true })
  .mysql({ ssl: { rejectUnauthorized: false }, timezone: 'Z' }) // mysql2's own pool options
  .attach();

await main.execute('UPDATE users SET name = ? WHERE id = ?', ['Ada', 7]);
await main.execute('UPDATE users SET name = :name WHERE id = :id', { id: 7, name: 'Ada' });
```

Parameters are `?` (an array) or `:name` (an object; `namedPlaceholders` is on unless
`.mysql(...)` turns it off). `native` is mysql2's promise `Pool`; transactions go through it
(`main.native.getConnection()`), and `main.mapError(e)` turns its errors into the error classes of
`@leyyo/sql`. `pool.min` is mysql2's `maxIdle`, `statementTimeoutMs` the `timeout` of every
`execute`. Where `.mysql(...)` and `.sql(...)` set the same option, `.sql(...)` wins and a warning
is logged.
