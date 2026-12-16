<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██
                    ░██
 ░███████  ░████████░██       ░█████████████  ░███████ ░████████  ░███████
░██       ░██    ░██░██░██████░██   ░██   ░██░██    ░██░██    ░██░██    ░██
 ░███████ ░██    ░██░██       ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
       ░██░██   ░███░██       ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
 ░███████  ░█████░██░██       ░██   ░██   ░██ ░███████ ░██    ░██ ░███████
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/sql-mono

SQL databases of the Leyyo platform for Node.js: the SQL base and its drivers. A connection is
named, set up the same way for every database, opens on its first statement (at bootstrap when it
is eager) and closes at shutdown, and is injected into services. A driver loads its library only
when a connection opens and re-exports it from its `/sdk` entry (`@leyyo/sql-postgres/sdk`). It runs plain statements with `execute`; everything else goes through the
library's own client (`native`). Errors of every library come out as the same error classes. Each
workspace versions on its own.

| Workspace | Folder                | Package               | What it is                                                         |
| --------- | --------------------- | --------------------- | ------------------------------------------------------------------ |
| base      | `workspaces/base`     | `@leyyo/sql`          | the SQL base                                                       |
| testing   | `workspaces/testing`  | `@leyyo/sql-testing`  | the shared driver tests, on Vitest; a dev dependency of tests only |
| sqlite    | `workspaces/sqlite`   | `@leyyo/sql-sqlite`   | the SQLite driver, on the built-in node:sqlite                     |
| postgres  | `workspaces/postgres` | `@leyyo/sql-postgres` | the PostgreSQL driver, on pg                                       |
| mysql     | `workspaces/mysql`    | `@leyyo/sql-mysql`    | the MySQL driver, on mysql2                                        |
| mssql     | `workspaces/mssql`    | `@leyyo/sql-mssql`    | the SQL Server driver, on mssql                                    |
| oracle    | `workspaces/oracle`   | `@leyyo/sql-oracle`   | the Oracle driver, on oracledb                                     |
| firebird  | `workspaces/firebird` | `@leyyo/sql-firebird` | the Firebird driver, on node-firebird                              |
| knex      | `workspaces/knex`     | `@leyyo/sql-knex`     | knex on a connection of any driver                                 |
| kysely    | `workspaces/kysely`   | `@leyyo/sql-kysely`   | Kysely on a connection of PostgreSQL, MySQL or SQLite              |
| migrate   | `workspaces/migrate`  | `@leyyo/sql-migrate`  | versioned migrations and seeds of the connections                  |

## Commands

| Command                    | What it does                                                           |
| -------------------------- | ---------------------------------------------------------------------- |
| `npm run check`            | typecheck, lint, format check, knip and the tests                      |
| `npm run build`            | builds every workspace into its `dist/`                                |
| `npm test`                 | runs the tests; a server's suite runs only when its URL is set         |
| `npm run test:dist`        | runs the tests against the built `dist/` output                        |
| `npm run fix`              | formats and fixes lint problems                                        |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks |
