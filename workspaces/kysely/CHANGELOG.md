# Changelog

## 2.0.29 (2026-12-17)

Give the Kysely close test its own id (sql-t411)

## 2.0.28 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4); isAmbiguous on mapped errors; Oracle keeps a done statement when its close fails (sql-5)

## 2.0.27 (2026-12-16)

Closing a Kysely instance on PostgreSQL rejects the checkouts still waiting and gives a late client back unused (sql-t390)

## 2.0.26 (2026-12-10)

SQL: cancel opening probes and stalled streams on shutdown; end an early stream with a bounded ROLLBACK
