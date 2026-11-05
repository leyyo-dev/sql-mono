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
import { SqliteDatabase } from '@leyyo/sql-sqlite';

const cache = SqliteDatabase.create('cache')
  .sql({ file: './data/cache.db' }) // `:memory:` for a database in memory
  .sqlite({ enableForeignKeyConstraints: true }) // the options of node:sqlite
  .attach();

await cache.execute('SELECT * FROM items WHERE id = ?', [1]);
await cache.execute('SELECT * FROM items WHERE id = :id', { id: 1 });
```

Statements run synchronously in the process; `native` is the `DatabaseSync` of `node:sqlite`.
`RAISE(...)` in a trigger comes out as `SqlRaisedError` with its message.
