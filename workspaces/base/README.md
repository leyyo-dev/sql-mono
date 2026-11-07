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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 database

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/sql

The SQL base of the Leyyo platform for Node.js. A driver (`@leyyo/sql-postgres`,
`@leyyo/sql-sqlite`, ...) creates a named connection; this package gives every connection the same
setup, the same `execute` and the same errors, and puts them into the lifecycle and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectSql, type SqlDatabase } from '@leyyo/sql';
import { PostgresDatabase } from '@leyyo/sql-postgres';

PostgresDatabase.create('reports')
  .sql({ host, database, user, password, pool: { max: 20 } }) // the same for every server database
  .pg({ application_name: 'reports' }) // the library's own options
  .attach(); // opens at bootstrap, closes at shutdown

@Injectable()
class ReportService {
  @InjectSql('reports') accessor db!: SqlDatabase;
  @InjectSql(PostgresDatabase, 'reports') accessor pg!: PostgresDatabase; // typed `native`

  async totals(): Promise<unknown[]> {
    const { rows } = await this.db.execute('SELECT * FROM totals WHERE year = $1', [2026]);
    return rows;
  }
}
```

| Member                                      | What it does                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `execute(sql, params?)`                     | one statement, parameters as the database writes them; `{ rows, affected }` |
| `native`                                    | the library's client (a pool), for everything else                          |
| `mapError(e, op?)`                          | turns an error of `native` into the classes below                           |
| `sqls.get(name?)`, `sqls.get(Class, name?)` | the connection of a name, typed by its class                                |

Errors: `SqlUnavailableError` and `SqlAuthenticationError` (503), `SqlConstraintError` and
`SqlDeadlockError` (409), `SqlRaisedError` (the database's own message), `SqlQueryError` and
`SqlDatabaseError` for anything else. The original error is the cause.

`@leyyo/sql/testing` has `sqlSuite`, the tests every driver passes.

## Health and metrics

When the application has imported `@leyyo/app-infra`, `SqlHost` gives every connection a
non-critical health check, `sql-<name>` (`ping`), and `sqlMetrics` measures the statements of
`execute` on the metrics endpoint:

| Metric                       | Labels                 |
| ---------------------------- | ---------------------- |
| `sql_queries_total`          | `connection`, `result` |
| `sql_query_duration_seconds` | `connection`           |

`result` is `ok` or `error`. `ping` is not measured, and the SQL text never becomes a label.
Without `@leyyo/app-infra` nothing is measured.
