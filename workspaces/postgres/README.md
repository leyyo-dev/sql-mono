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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-postgres

The PostgreSQL driver of `@leyyo/sql`, on `pg`. Applications import `pg` from here and never
install it themselves.

```ts
import { SQL_POSTGRES_CONFIG, SqlPostgres } from '@leyyo/sql-postgres';

const main = SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // SQL_POSTGRES_*
const reports = SqlPostgres.create('reports')
  .configure({ host, port: 5432, database, user, password, pool: { max: 20 }, ssl: true })
  .native({ ssl: { rejectUnauthorized: false } }) // pg's own pool options
  .attach();

await main.execute('UPDATE users SET name = $2 WHERE id = $1', [7, 'Ada']);
```

| Key                                                 | Field                |
| --------------------------------------------------- | -------------------- |
| `SQL_POSTGRES_HOST`, `PGHOST`                       | `host`               |
| `SQL_POSTGRES_PORT`, `PGPORT`                       | `port`               |
| `SQL_POSTGRES_DATABASE`, `PGDATABASE`               | `database`           |
| `SQL_POSTGRES_USER`, `PGUSER`                       | `user`               |
| `SQL_POSTGRES_PASSWORD`                             | `password` (secret)  |
| `SQL_POSTGRES_POOL_MIN`, `_MAX`, `_IDLE_TIMEOUT_MS` | `pool`               |
| `SQL_POSTGRES_CONNECT_TIMEOUT_MS`                   | `connectTimeoutMs`   |
| `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`                 | `statementTimeoutMs` |
| `SQL_POSTGRES_SSL`                                  | `ssl`                |

pg's own variables are aliases of the keys (`SQL_POSTGRES_HOST` wins); the password has none,
since secrets never move through aliases. A connection named `reports` reads
`SQL_POSTGRES_REPORTS_*`, without aliases.

Parameters are positional (`$1`, `$2`, ...). `native` is pg's `Pool`; transactions and streams go
through it (`main.native.connect()`), and `main.mapError(e)` turns its errors into the error
classes of `@leyyo/sql`. Where `.native(...)` and the options set the same thing, the options win
and a warning is logged.
