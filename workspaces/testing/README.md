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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 sql
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/sql-testing

The shared tests of the sql packages, on Vitest: every package built on `@leyyo/sql` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/sql-testing
```

```ts
import { sqlSuite } from '@leyyo/sql-testing';

sqlSuite(2, { attach, dialect });
```

`insertNative` of the target (optional) inserts a row through the client of an open transaction
(`db.activeNative()`) with the library's own call; with it the suite checks that such a statement
is committed and rolled back with the transaction (sql-t421). A driver whose transactions hold no
client says `hasTransactionNative: false` in its dialect, and the suite expects the developer
error instead.

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest.

## Exports

- `sqlSuite`: the behaviour every SQL driver must have; it works on a table of its own, drops it and closes the connection at the end.

Types:

- `SqlSuiteTarget`: what the suite runs on.
- `SqlSuiteDialect`: the statements of the suite in the database's own dialect.
