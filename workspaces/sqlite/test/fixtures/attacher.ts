// A stand-in for another package: its folder is registered as a package in the tests.
import { SqlSqlite, type SqlSqliteSetup } from '@leyyo/sql-sqlite';

/** Creates a SQLite setup from this package's own code. */
export function createHere(name: string): SqlSqliteSetup {
  return SqlSqlite.create(name);
}

/** Attaches a setup from this package's own code. */
export function attachHere(setup: { attach(): unknown }): unknown {
  return setup.attach();
}
