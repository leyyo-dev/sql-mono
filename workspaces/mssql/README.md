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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-mssql

The Microsoft SQL Server (and Azure SQL) driver of `@leyyo/sql`, on `mssql` (tedious).
Applications import `mssql` from here and never install it themselves.

```ts
import { MssqlDatabase } from '@leyyo/sql-mssql';

const main = MssqlDatabase.create()
  .sql({ host, port: 1433, database, user, password, pool: { max: 20 }, ssl: true })
  .mssql({ options: { trustServerCertificate: true, instanceName: 'SQLEXPRESS' } }) // mssql's own config
  .attach();

await main.execute('UPDATE users SET name = @name WHERE id = @id', { id: 7, name: 'Ada' });
await main.execute('SELECT * FROM users WHERE id = @p0', [7]);
```

Parameters are named, `@name` (an object); an array binds `@p0`, `@p1`, ... A statement that
returns a record set counts as a read (`affected` is 0). `native` is mssql's `ConnectionPool`;
transactions, typed inputs and bulk loads go through it, and `main.mapError(e)` turns its errors
into the error classes of `@leyyo/sql`. `ssl` sets `options.encrypt`. Where `.mssql(...)` and
`.sql(...)` set the same option, `.sql(...)` wins and a warning is logged.
