# Contributing

Leyyo monorepo of SQL databases (the leyyo `mon` rules). The base package `@leyyo/sql` lives in
`workspaces/base`; every driver is `@leyyo/sql-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The design and its decisions are in
`docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono; `workspaces.md` lists the drivers planned.
The developer tools (version, commit, publish, banner) come from the global leyyo CLI
(`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/util-retry` is a peer dependency of `@leyyo/sql`: the runs of a transaction after a
  conflict wait through its `retryTool` (`prd.5.4`), never a retry of its own; so does the
  history's create of `@leyyo/sql-migrate` after a conflict, its peer too.
- `@leyyo/sql` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only. A driver loads it with
  `await import(...)` when the connection opens (types with `import type`), so importing the
  driver loads no library, and re-exports it from its `/sdk` entry only (`pg` from
  `@leyyo/sql-postgres/sdk`, `mysql` from `@leyyo/sql-mysql/sdk`, `mssql`, `oracledb`,
  `firebird` of node-firebird), never
  from its main entry. SQLite uses the built-in `node:sqlite`, loaded the same way.
- `@leyyo/sql-knex` installs and re-exports `knex`; it never depends on a driver, which the
  application chooses. Its tests use the drivers as dev dependencies.
- `@leyyo/sql-kysely` installs and re-exports `kysely` the same way; its dialects run on the
  drivers' own clients and never end them.
- No package reads environment variables; the application passes the options.
- There is no `sql-contracts` and no `sql-types`.
- Inside this repository packages resolve to their source through the `@leyyo/sql-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- SQL databases are not providers (`prv.6.1`); the drivers follow the leyyo `dsr` rule. A driver
  `Sql{Driver}` extends `SqlBase<N, O, C>`, its setup `Sql{Driver}Setup` extends `SqlSetup`; it
  has an options type `Sql{Driver}Options`, an on-demand config class `Sql{Driver}Config`
  (`SQL_{DRIVER}_*`, the library's own variables as `@Alias`es, never for secrets) and its FQN
  `SQL_{DRIVER}_CONFIG`. `.configure(...)` takes the options or the config, `.native(...)` the
  library's own options; `.attach()` adds the connection to the pool (`sqls.get(name)`, `main`
  without a name, `@InjectSql`), and `SqlHost` reads the config and opens and closes the
  connections with the lifecycle.
- A driver maps the errors of its library to the error classes of `@leyyo/sql` in `errorClassOf`.
  A taken key (unique, primary key) is `SqlDuplicateError` (409); a foreign key, check or
  not-null failure `SqlIntegrityError` (422). A driver whose library tells the table or the
  columns of a taken key overrides `tableOf` and `fieldsOf`; the base puts the fields declared with
  `.uniques(...)` over them. Never a value of the key in the params (it may be personal data).
- The connection fields of a driver's config (host, port, database, user, password, SSL, a file
  and the like) are `@Sealed()` (`dsr.9.1`); the pool, the timeouts and other tuning are not.
- The virtual layers (`@leyyo/sql-knex`, `@leyyo/sql-kysely`) build on `layer.ts` of `@leyyo/sql`
  (`mon.3.11`): `SqlLayerSetup`, `SqlLayerItemBase`, `SqlLayerTypeRegistry` and `SqlLayerPool`,
  given the layer's `SqlLayerSpec` (`src/spec.ts`: its names and the factories of its developer
  errors, each with a literal key). A layer keeps its library code, its type entries, its host and
  its inject decorator.
- Hooks (`docs/hooks.md` of leyyo/common-mono): `sqls.hook(...)` adds to the `HookSet<SqlHook>` of
  `src/hooks.ts`; `SqlBase.connect()` sends `opened` through `sourceHookTool` after the open and
  `close()` sends `closed`, so every driver (NewSQL ones included) reports without code of its
  own. `sqls.$testReset()` forgets the hooks too.
- A connection's own hooks (`.hook(...)` of `SqlSetup`, the one setup method that may repeat) go
  into a `HookSet` of that setup; `_build()` hands it to the connection with
  `$leyyo.setHooks(...)` after the factory, so drivers need no code for it, and the base passes it
  as `own` to `sourceHookTool`. The base never checks `sqlHooks.isEmpty` itself: the hooks of
  every data source (`sourceHooks` of core) or the connection's own may be there without the
  area's; `sourceHookTool` decides and builds nothing when no hook would take the event. Tests
  that use `sourceHooks` reset it with `sourceHooks.$testReset()`.
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`, with `import.meta.url`: `attachGuard` and the `where` of developer errors know the
  package's frames only then, so a connection created or attached by another package's code is
  refused. A connection a virtual layer builds for itself (`build()`, outside `sqls`) is no attach:
  `layer.ts` creates its setup inside `sqlBuildScope` (internal to `@leyyo/sql`).
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[sql-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Test runs are quiet: console output shows only for failing tests.
- A connection opens on its first statement unless it is eager: a test that checks the open at
  bootstrap, or reads `native` right after `SqlHost.connect()`, configures the connection with
  `eager: true` (or loads `SQL_EAGER=true`).
- Shared helpers come from `@leyyo/core/testing` (`testTool`: config sources, `codeOf`,
  `rejectionOf`, `settle`, a recording hook transport, `envOf` for the keys of a server); never
  copy them into a test file. `sqlSuite` keeps its own few lines, since its peer range of
  `@leyyo/core` predates `@leyyo/core/testing`.
- Every driver runs the shared suite of `@leyyo/sql-testing` (`sqlSuite`). SQLite runs it always,
  in memory; the server drivers run it through their own config when its host is set and are
  skipped otherwise: `SQL_POSTGRES_HOST` (or `PGHOST`), `SQL_MYSQL_HOST`, `SQL_MSSQL_HOST`,
  `SQL_ORACLE_HOST` (or `SQL_ORACLE_CONNECT_STRING`), `SQL_FIREBIRD_HOST`, with the other `SQL_{DRIVER}_*` keys of the
  driver's README. Oracle runs in thin mode, or in thick mode when `SQL_ORACLE_LIB_DIR` names the
  folder of Instant Client. The live knex tests read the same keys, through the drivers'
  configs.
- A local run, on the containers of the leyyo catalog (`test-containers/README.md` of
  leyyo/docker-compose), whose Env blocks give the variables: `ly-postgres`, `ly-mysql`, `ly-mssql`
  (SQL Server 2025, amd64; heavy, start it alone and stop it after its tests) `ly-oracle`
  (heavy too) and `ly-firebird` (Firebird 5). Start one with
  `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile postgres up -d`.
  `ly-mssql` answers with a self-signed certificate: the knex MSSQL tests need
  `SQL_MSSQL_SSL=false` (tedious refuses the certificate otherwise).
- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each package it changes and leaves the others as they are. Stage the files (`git add`), then `leyyo commit "<message>"` raises the build number of the changed packages when needed (`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook (`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the version of a package that did not change.
