<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██       ░██
                    ░██       ░██
 ░███████  ░████████░██       ░██    ░██░████████  ░███████░██    ░██
░██       ░██    ░██░██░██████░██   ░██ ░██    ░██░██    ░██░██  ░██
 ░███████ ░██    ░██░██       ░███████  ░██    ░██░█████████ ░█████
       ░██░██   ░███░██       ░██   ░██ ░██    ░██░██       ░██  ░██
 ░███████  ░█████░██░██       ░██    ░██░██    ░██ ░███████░██    ░██
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 query-builder
🟩 knex

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-knex

Knex on a SQL connection of `@leyyo/sql`, whatever its driver. Applications import `knex` from
here and never install it themselves; the connection's driver comes from its own package.

```ts
import { InjectKnex, SqlKnex } from '@leyyo/sql-knex';
import { PostgresDatabase } from '@leyyo/sql-postgres';

PostgresDatabase.create('main').sql({ host, database, user, password }).attach();
SqlKnex.create().database('main').attach(); // the name in sqls, a DI token or the connection

@Injectable()
class UserService {
  @InjectKnex() accessor kx!: SqlKnex;

  async rename(id: number, name: string): Promise<void> {
    await this.kx.native('users').where({ id }).update({ name }); // PostgreSQL, MySQL, Oracle
    await this.kx.execute(this.kx.native('users').where({ id }).update({ name })); // every driver
  }
}
```

- `.database(ref)` is required and resolved at bootstrap; a missing connection stops the start.
  `.knex(options)` takes knex's own config without `connection` and `pool`; the client follows
  the connection's driver; CockroachDB, YugabyteDB and TiDB of `@leyyo/newsql-*` are known too.
- On PostgreSQL, MySQL and Oracle (and CockroachDB, YugabyteDB and TiDB) `native` runs on the connection's own pool: `await`,
  transactions and streams work, and knex never closes the pool. On MSSQL and SQLite it only builds
  queries; run them with `execute`.
- `execute(query)` runs a query, a raw statement or a schema change through the connection's
  `execute`, with the error classes of `@leyyo/sql`. Errors of `await kx.native(...)` are the
  library's; `kx.database.mapError(e)` maps them.
