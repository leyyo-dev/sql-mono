<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██                           ░██░██   ░██
                    ░██                           ░██      ░██
 ░███████  ░████████░██        ░███████  ░████████░██░██░████████░███████
░██       ░██    ░██░██░██████░██       ░██    ░██░██░██   ░██  ░██    ░██
 ░███████ ░██    ░██░██        ░███████ ░██    ░██░██░██   ░██  ░█████████
       ░██░██   ░███░██              ░██░██   ░███░██░██   ░██  ░██
 ░███████  ░█████░██░██        ░███████  ░█████░██░██░██    ░████░███████
                 ░██                           ░██
                 ░██                           ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database
🟩 sqlite

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql-sqlite

The SQLite driver of `@leyyo/sql`, on the built-in `node:sqlite`; no other dependency.

```ts
import { SQL_SQLITE_CONFIG, SqlSqlite } from '@leyyo/sql-sqlite';

const main = SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach(); // SQL_SQLITE_*
const cache = SqlSqlite.create('cache')
  .configure({ file: './data/cache.db' }) // `:memory:` for a database in memory
  .native({ enableForeignKeyConstraints: true }) // the options of node:sqlite
  .attach();

await cache.execute('SELECT * FROM items WHERE id = ?', [1]);
await cache.execute('SELECT * FROM items WHERE id = :id', { id: 1 });
```

| Key                       | Field        |
| ------------------------- | ------------ |
| `SQL_SQLITE_FILE`         | `file`       |
| `SQL_SQLITE_IS_READ_ONLY` | `isReadOnly` |

Statements run synchronously in the process; `native` is the `DatabaseSync` of `node:sqlite`.
`RAISE(...)` in a trigger comes out as `SqlRaisedError` with its message.
