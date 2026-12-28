# Changelog

## 2.0.11 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.10 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.9 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.8 (2026-12-26)

sql: open transactions leave one connection of the pool free for the work beside them (sql-t513 to sql-t516)

## 2.0.7 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.6 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.5 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.4 (2026-12-23)

real-server fixes: ClickHouse statement limit kept by the driver; Firebird schema statements retried on a metadata conflict; CockroachDB INT contract (columnar-257, sql-450, newsql-148)

## 2.0.3 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.2 (2026-12-20)

sql: activeNative, the client of the open transaction, in the base and the six drivers (sql-418)

## 2.0.1 (2026-12-17)

Firebird: the login is SRP only, never Legacy_Auth unless authPlugins says so (sql-t409)

## 2.0.0 (2026-12-16)

Firebird driver: @leyyo/sql-firebird on node-firebird, pure JavaScript (sql-387)
