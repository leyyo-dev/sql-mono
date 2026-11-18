# Later phases

- [3][np] **Parameter rewriting**: one placeholder style for every database, if it is ever needed;
  today every database keeps its own (`design.md` section 7).

## From the notes (user, 2026-11-17)

- [5][low] oracle: `commit` closes the connection unguarded after `connection.commit()`
  (`oracle/src/oracle.ts` near 339; `run` near 297 too), so a failed close is reported as a failed
  commit (audit 3, L2).

## Docs out of date (user, 2026-11-17)

Found while writing `docs/use-cases.md`; the code is right, the docs follow it.

- [6][mid] `docs/design.md` section 1 puts transactions, streams, batches, metrics and pings out of
  scope; `SqlBase` has `transaction` (isolation, read-only, deadlock retries), `stream`, `batch`,
  `ping` and `sqlMetrics`.
- [7][mid] The comments of `SqlBase` and `SqlTransactionOptions` say the newsql drivers set their
  own transaction retries; none overrides `transactionRetries`, so it stays 0 (as newsql's
  `design.md` says).

## From the SDK list (user, 2026-11-18)

- [8][low] Add the **serverless drivers**: Neon (`@neondatabase/serverless`, Postgres over
  HTTP / WebSocket), PlanetScale (`@planetscale/database`, MySQL over HTTP) and libSQL / Turso
  (`@libsql/client`, beside `workspaces/sqlite`).

## Ids and seeds (user, 2026-11-18)

- [9][mid] Give `SqlResult` an `insertId?: number | bigint | string`, filled where the driver
  tells it: mysql2's `insertId` and `node:sqlite`'s `lastInsertRowid`, today lost by `execute`;
  PostgreSQL, SQL Server and SQLite 3.35+ already give the id as a row (`RETURNING`,
  `OUTPUT INSERTED`). Add Oracle's `RETURNING ... INTO` (an out bind), which `execute` cannot read
  today.
- [10][mid] Write the rule for seeds of tables with ids the database makes (`AUTO_INCREMENT`,
  `SERIAL`, `IDENTITY`, a sequence) in the README of `@leyyo/sql-migrate`: a seed upserts by a
  natural key (`ON CONFLICT (code)`, `ON DUPLICATE KEY UPDATE`, `MERGE`) and refers to another
  table's record by a subquery on its natural key; a TS seed may take the id from `RETURNING` or
  `insertId` ([9]) for the next record.
