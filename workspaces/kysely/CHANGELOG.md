# Changelog

## 2.0.27 (2026-12-16)

Closing a Kysely instance on PostgreSQL rejects the checkouts still waiting and gives a late client back unused (sql-t390)

## 2.0.26 (2026-12-10)

SQL: cancel opening probes and stalled streams on shutdown; end an early stream with a bounded ROLLBACK
