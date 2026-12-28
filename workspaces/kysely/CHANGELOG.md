# Changelog

## 2.0.41 (2026-12-28)

texts of SqlQuotaError and the nested propagation

## 2.0.40 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.39 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.38 (2026-12-25)

sql: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.37 (2026-12-25)

sql: deadlocks, time limits and closing connections hold in every driver

## 2.0.35 (2026-12-24)

SQLite transactions start as writers (BEGIN IMMEDIATE), so a second process that migrates or writes after a read waits; a second connection of the same process fails at once with its cause (common-2070)

## 2.0.34 (2026-12-23)

a Kysely or knex instance attached late resolves; a source attached in a hook gets its migrations and seeds in that start (record-39)

## 2.0.33 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.32 (2026-12-23)

sql-knex, sql-kysely: knex and kysely are re-exported from a /sdk entry, not from the main entry (sql-314)

## 2.0.31 (2026-12-23)

sql-kysely: SqlKyselyJoinDialect is exported, for a layer that builds its own Kysely on a type's dialect (orm-242)

## 2.0.30 (2026-12-23)

sql-knex, sql-kysely: join an open transaction of the connection on PostgreSQL, MySQL and SQLite; a transaction of theirs inside it is a savepoint (sql-423)

## 2.0.29 (2026-12-17)

Give the Kysely close test its own id (sql-t411)

## 2.0.28 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.27 (2026-12-16)

Closing a Kysely instance on PostgreSQL rejects the checkouts still waiting and gives a late client back unused (sql-t390)

## 2.0.26 (2026-12-10)

SQL: cancel opening probes and stalled streams on shutdown; end an early stream with a bounded ROLLBACK
