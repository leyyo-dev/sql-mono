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
import { InjectSql, type SqlBase } from '@leyyo/sql';
import { SQL_POSTGRES_CONFIG, SqlPostgres } from '@leyyo/sql-postgres';

SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach(); // `main`, reads SQL_POSTGRES_*
SqlPostgres.create('reports') // reads SQL_POSTGRES_REPORTS_*
  .configure(SQL_POSTGRES_CONFIG)
  .native({ application_name: 'reports' }) // the library's own options
  .attach(); // opens at bootstrap, closes at shutdown

@Injectable()
class ReportService {
  @InjectSql('reports') accessor db!: SqlBase;
  @InjectSql(SqlPostgres, 'reports') accessor pg!: SqlPostgres; // typed `native`

  async totals(): Promise<unknown[]> {
    const { rows } = await this.db.execute('SELECT * FROM totals WHERE year = $1', [2026]);
    return rows;
  }
}
```

## Setup

Every driver (the leyyo `dsr` rule) has a DI class `Sql{Driver}`, its setup `Sql{Driver}Setup`, an
options type `Sql{Driver}Options`, a config class `Sql{Driver}Config` and its FQN
`SQL_{DRIVER}_CONFIG`. `create(name?)` gives the setup; the name is `main` without one.

| Method              | Takes                                                                               |
| ------------------- | ----------------------------------------------------------------------------------- |
| `.configure(value)` | required, once: the options, or the config (FQN, class or arrow), read at bootstrap |
| `.native(options)`  | optional, once: the library's own options, which no environment variable carries    |
| `.attach()`         | adds the connection to the pool; it opens at bootstrap                              |

The config of a driver is an on-demand section: an application that gives options sets none of
its keys. A connection named other than `main` reads `SQL_{DRIVER}_{NAME}_*` from a fork the
driver makes for the name. Never pass `config.get(...)` to `.configure(...)`: the config is loaded
after `.attach()`.

| Member                                      | What it does                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `execute(sql, params?)`                     | one statement, parameters as the database writes them; `{ rows, affected }` |
| `native`                                    | the library's client (a pool), once the connection is open                  |
| `mapError(e, op?)`                          | turns an error of `native` into the classes below                           |
| `sqls.get(name?)`, `sqls.get(Class, name?)` | the connection of a name (`main` without one), typed by its class           |

Errors: `SqlUnavailableError` and `SqlAuthenticationError` (503), `SqlConstraintError` and
`SqlDeadlockError` (409), `SqlRaisedError` (the database's own message), `SqlQueryError` and
`SqlDatabaseError` for anything else. The original error is the cause.

`@leyyo/sql/testing` has `sqlSuite`, the tests every driver passes. A driver's config uses
`SqlPoolConfig` for its `pool` fields.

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
