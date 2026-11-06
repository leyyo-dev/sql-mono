# Contributing

Leyyo monorepo of SQL databases (the leyyo `mon` rules). The base package `@leyyo/sql` lives in
`workspaces/base`; every driver is `@leyyo/sql-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The design and its decisions are in
`docs/design.md`, the later phases in `docs/todo.md`; `workspaces.md` lists the drivers planned.
The developer tools (version, commit, publish, banner) come from the global leyyo CLI
(`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/sql` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported from it (`pg` from
  `@leyyo/sql-postgres`, `mysql2/promise`, `mssql`, `oracledb`). SQLite uses the built-in
  `node:sqlite`.
- `@leyyo/sql-knex` installs and re-exports `knex`; it never depends on a driver, which the
  application chooses. Its tests use the drivers as dev dependencies.
- No package reads environment variables; the application passes the options.
- There is no `sql-contracts` and no `sql-types`.
- Inside this repository packages resolve to their source through the `@leyyo/sql-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- SQL databases are not providers (`prv.6.1`): a driver extends `SqlDatabase`, its setup
  `SqlSetup`; `.attach()` adds the connection to the pool (`sqls.get(name)`, `@InjectSql`), and
  `SqlHost` opens and closes them with the lifecycle.
- A driver maps the errors of its library to the error classes of `@leyyo/sql` in `errorClassOf`.
- Every package registers itself with `packageGuard` in `src/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, with hierarchical ids.
- Test runs are quiet: console output shows only for failing tests.
- Every driver runs the shared suite of `@leyyo/sql/testing` (`sqlSuite`). SQLite runs it always,
  in memory; the server drivers run it when their URL is set and are skipped otherwise:
  `POSTGRES_URL`, `MYSQL_URL`, `MSSQL_URL`, `ORACLE_URL`, each
  `{scheme}://user:password@host:port/database` (the service name for Oracle). Oracle runs in thin
  mode, or in thick mode when `ORACLE_CLIENT_DIR` names the folder of Instant Client. The knex
  tests run on the same URLs.
- A local run, in throwaway containers:
  `postgres:16-alpine`, `mysql:8.4`, `mcr.microsoft.com/mssql/server:2022-latest` (amd64) and
  `gvenzl/oracle-free:23-slim`.

## Before committing

`npm run check` must pass. Every commit raises the version, the same in every workspace:
`leyyo commit "<message>"` raises the build number when needed. The pre-commit hook
(`leyyo guard`) refuses a commit whose version is not greater than the one in `HEAD`.
