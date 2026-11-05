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
import { PostgresDatabase } from '@leyyo/sql-postgres';

const main = PostgresDatabase.create()
  .sql({ host, port: 5432, database, user, password, pool: { max: 20 }, ssl: true })
  .pg({ ssl: { rejectUnauthorized: false } }) // pg's own pool options
  .attach();

await main.execute('UPDATE users SET name = $2 WHERE id = $1', [7, 'Ada']);
```

Parameters are positional (`$1`, `$2`, ...). `native` is pg's `Pool`; transactions and streams go
through it (`main.native.connect()`), and `main.mapError(e)` turns its errors into the error
classes of `@leyyo/sql`. Where `.pg(...)` and `.sql(...)` set the same option, `.sql(...)` wins
and a warning is logged.
