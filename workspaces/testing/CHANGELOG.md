# Changelog

## 2.0.15 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.14 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.13 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.12 (2026-12-26)

sql: open transactions leave one connection of the pool free for the work beside them (sql-t513 to sql-t516)

## 2.0.11 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.10 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.9 (2026-12-20)

sql: activeNative, the client of the open transaction, in the base and the six drivers (sql-418)

## 2.0.8 (2026-12-16)

Suite: namesTable for databases whose duplicate error names no table (newsql-106)

## 2.0.7 (2026-12-16)

Savepoints: db.savepoint(work) and @Transactional({ propagation: 'nested' }) (sql-11)

## 2.0.6 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.5 (2026-12-14)

Mark the Node.js-only packages: the node-only keyword and the runtime line of the README (key.1.8)
