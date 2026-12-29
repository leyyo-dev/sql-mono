# Changelog

## 2.0.64 (2026-12-29)

docs: the pool waits 15 s for a connection, the request scope is reserved, what the migrations leave out on purpose

## 2.0.63 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.62 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.61 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.60 (2026-12-26)

sql: open transactions leave one connection of the pool free for the work beside them (sql-t513 to sql-t516)

## 2.0.59 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.58 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.55 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.54 (2026-12-24)

SQLite transactions start as writers (BEGIN IMMEDIATE), so a second process that migrates or writes after a read waits; a second connection of the same process fails at once with its cause (common-2070)

## 2.0.53 (2026-12-24)

SQLite waits 5 s for a lock by default (busyTimeoutMs); the warning of a late source is logged (leyyo.sql.migrate.late.source)

## 2.0.52 (2026-12-23)

the host uses the core's attach watch (record-39)

## 2.0.51 (2026-12-23)

a Kysely or knex instance attached late resolves; a source attached in a hook gets its migrations and seeds in that start (record-39)

## 2.0.50 (2026-12-23)

sql: a store or database attached after the host's bootstrap is opened, checked and closed by the host (record-39)

## 2.0.49 (2026-12-20)

sql: activeNative, the client of the open transaction, in the base and the six drivers (sql-418)

## 2.0.48 (2026-12-18)

Move the pool onto core's dataSourcePools (common-1980)

## 2.0.47 (2026-12-17)

Oracle: insertId from the one out bind of RETURNING ... INTO (sql-9)

## 2.0.46 (2026-12-16)

Savepoints: db.savepoint(work) and @Transactional({ propagation: 'nested' }) (sql-11)

## 2.0.45 (2026-12-16)

insertId of MySQL and SQLite (sql-9); a pg connection string that sets TLS is refused (sql-336, sql-353); design section 1 up to date (sql-6)

## 2.0.44 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.43 (2026-12-11)

a connection another driver opened counts as opened: isOpen in the connection spec (common-1503)

## 2.0.42 (2026-12-11)

sql: README and SqlHost say the health check opens an idle required connection

## 2.0.41 (2026-12-11)

sql: postgres listen, abort of a shared first open passed to the drivers

## 2.0.40 (2026-12-11)

test: one start try where a failing start is expected; core 2.0.183

## 2.0.39 (2026-12-10)

SQL: cancel opening probes and stalled streams on shutdown; end an early stream with a bounded ROLLBACK

## 2.0.38 (2026-12-07)

Add afterCommit to SQL transactions
