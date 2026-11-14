// A stand-in for another package: its folder is registered as a package in the tests.
import { SqlKnex, type SqlKnexSetup } from '@leyyo/sql-knex';

/** Creates a knex setup from this package's own code. */
export function createHere(name: string): SqlKnexSetup {
  return SqlKnex.create(name);
}

/** Attaches a setup from this package's own code. */
export function attachHere(setup: { attach(): unknown }): unknown {
  return setup.attach();
}
