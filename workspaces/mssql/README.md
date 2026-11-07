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
import { SQL_MSSQL_CONFIG, SqlMssql } from '@leyyo/sql-mssql';

const main = SqlMssql.create()
  .configure(SQL_MSSQL_CONFIG) // SQL_MSSQL_*
  .native({ options: { trustServerCertificate: true, instanceName: 'SQLEXPRESS' } }) // mssql's own config
  .attach();

await main.execute('UPDATE users SET name = @name WHERE id = @id', { id: 7, name: 'Ada' });
await main.execute('SELECT * FROM users WHERE id = @p0', [7]);
```

| Key                                              | Field                |
| ------------------------------------------------ | -------------------- |
| `SQL_MSSQL_HOST`                                 | `host`               |
| `SQL_MSSQL_PORT`                                 | `port`               |
| `SQL_MSSQL_DATABASE`                             | `database`           |
| `SQL_MSSQL_USER`                                 | `user`               |
| `SQL_MSSQL_PASSWORD`                             | `password` (secret)  |
| `SQL_MSSQL_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS` | `pool`               |
| `SQL_MSSQL_CONNECT_TIMEOUT_MS`                   | `connectTimeoutMs`   |
| `SQL_MSSQL_STATEMENT_TIMEOUT_MS`                 | `statementTimeoutMs` |
| `SQL_MSSQL_SSL`                                  | `ssl`                |

mssql reads no environment variable of its own, so the keys have no aliases. The options are the
same without a config: `.configure({ host, port: 1433, database, user, password })`.

Parameters are named, `@name` (an object); an array binds `@p0`, `@p1`, ... A statement that
returns a record set counts as a read (`affected` is 0). `native` is mssql's `ConnectionPool`;
transactions, typed inputs and bulk loads go through it, and `main.mapError(e)` turns its errors
into the error classes of `@leyyo/sql`. `ssl` sets `options.encrypt`. Where `.native(...)` and the
options set the same thing, the options win and a warning is logged.

<!-- lists:start -->

## Environment variables

| Key                              | Type                 | Default    | Secret | Aliases |
| -------------------------------- | -------------------- | ---------- | ------ | ------- |
| `SQL_MSSQL_HOST`                 | text                 | (required) |        |         |
| `SQL_MSSQL_PORT`                 | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_DATABASE`             | text                 | (required) |        |         |
| `SQL_MSSQL_USER`                 | text                 | (required) |        |         |
| `SQL_MSSQL_PASSWORD`             | text \| undefined    | (optional) | secret |         |
| `SQL_MSSQL_POOL_MIN`             | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_POOL_MAX`             | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_POOL_IDLE_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_CONNECT_TIMEOUT_MS`   | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_STATEMENT_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `SQL_MSSQL_SSL`                  | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
