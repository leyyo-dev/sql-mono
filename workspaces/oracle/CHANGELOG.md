# Changelog

## 2.0.43 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.42 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.41 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.40 (2026-12-26)

sql: open transactions leave one connection of the pool free for the work beside them (sql-t513 to sql-t516)

## 2.0.39 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.38 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.37 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.36 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.35 (2026-12-20)

sql: activeNative, the client of the open transaction, in the base and the six drivers (sql-418)

## 2.0.34 (2026-12-17)

Oracle: insertId from the one out bind of RETURNING ... INTO (sql-9)

## 2.0.33 (2026-12-16)

Savepoints: db.savepoint(work) and @Transactional({ propagation: 'nested' }) (sql-11)

## 2.0.32 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.31 (2026-12-14)

Mark the Node.js-only packages: the node-only keyword and the runtime line of the README (key.1.8)

## 2.0.30 (2026-12-10)

SQL: cancel opening probes and stalled streams on shutdown; end an early stream with a bounded ROLLBACK

## 2.0.29 (2026-12-03)

Raise the @leyyo/sql peer floor to ^2.0.37
