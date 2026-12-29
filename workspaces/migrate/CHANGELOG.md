# Changelog

## 2.0.41 (2026-12-29)

docs: the pool waits 15 s for a connection, the request scope is reserved, what the migrations leave out on purpose

## 2.0.40 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.39 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.38 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.37 (2026-12-27)

sql-migrate: SQL_MIGRATE_IS_ALL_OR_NOTHING, a failing migration takes back the migrations of its run (nvl-1046, sql-t519 to sql-t521)

## 2.0.36 (2026-12-26)

sql-migrate: a failing statement is logged by its number, line and masked text (nvl-1046, sql-t518)

## 2.0.35 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.34 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.33 (2026-12-24)

sql-migrate: an optional connection that is down at start stops nothing, its steps run on its return (sql-t473)

## 2.0.32 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.31 (2026-12-24)

SQLite transactions start as writers (BEGIN IMMEDIATE), so a second process that migrates or writes after a read waits; a second connection of the same process fails at once with its cause (common-2070)

## 2.0.30 (2026-12-24)

SQLite waits 5 s for a lock by default (busyTimeoutMs); the warning of a late source is logged (leyyo.sql.migrate.late.source)

## 2.0.29 (2026-12-23)

migrate hosts warn once for a source attached after the start (record-39)

## 2.0.28 (2026-12-23)

a Kysely or knex instance attached late resolves; a source attached in a hook gets its migrations and seeds in that start (record-39)

## 2.0.27 (2026-12-23)

real-server fixes: ClickHouse statement limit kept by the driver; Firebird schema statements retried on a metadata conflict; CockroachDB INT contract (columnar-257, sql-450, newsql-148)

## 2.0.26 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.25 (2026-12-18)

sql-migrate: check the history at start where migrations don't run (migrate-29)

## 2.0.24 (2026-12-17)

Migrate: the history's create retries a metadata conflict through retryTool (defensive; the conflict was not reproduced)

## 2.0.23 (2026-12-16)

Migrate: Firebird, its lock a history row never committed (sql-387)

## 2.0.22 (2026-12-16)

insertId of MySQL and SQLite (sql-9); a pg connection string that sets TLS is refused (sql-336, sql-353); design section 1 up to date (sql-6)

## 2.0.21 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.20 (2026-12-11)

sql: postgres listen, abort of a shared first open passed to the drivers

## 2.0.19 (2026-12-07)

Depend on the stable lock 2.0

## 2.0.18 (2026-12-03)

README: import @leyyo/sql-migrate for its tasks
