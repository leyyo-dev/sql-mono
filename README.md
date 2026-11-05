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
named, set up the same way for every database, opens at bootstrap and closes at shutdown, and is
injected into services. It runs plain statements with `execute`; everything else goes through the
library's own client (`native`). Errors of every library come out as the same error classes. All
workspaces share one version.

| Workspace | Folder                | Package               | What it is                                     |
| --------- | --------------------- | --------------------- | ---------------------------------------------- |
| base      | `workspaces/base`     | `@leyyo/sql`          | the SQL base and the shared driver tests       |
| sqlite    | `workspaces/sqlite`   | `@leyyo/sql-sqlite`   | the SQLite driver, on the built-in node:sqlite |
| postgres  | `workspaces/postgres` | `@leyyo/sql-postgres` | the PostgreSQL driver, on pg                   |

## Commands

| Command                    | What it does                                                              |
| -------------------------- | ------------------------------------------------------------------------- |
| `npm run check`            | typecheck, lint, format check, knip and the tests                         |
| `npm run build`            | builds every workspace into its `dist/`                                   |
| `npm test`                 | runs the tests; the PostgreSQL suite runs only when `POSTGRES_URL` is set |
| `npm run test:dist`        | runs the tests against the built `dist/` output                           |
| `npm run fix`              | formats and fixes lint problems                                           |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed    |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks    |
