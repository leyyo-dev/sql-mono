import { Injectable, OnBootstrap, OnReady, OnShutdown, OnVerify, type HookCall } from '@leyyo/core';
import { SqlHost } from '@leyyo/sql';
import { knexes } from './knex.ts';

// The pool with the methods the package uses itself.

/**
 * Makes the connection of every knex at bootstrap (one attached later as it is attached) and closes the ones the knexes own at
 * shutdown. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlKnexHost {
  /**
   * Opens or shares the connection of every attached knex; one that fails stops the start.
   * @throws {DeveloperError} `leyyo.sql.knex.missing-driver`,
   * `leyyo.sql.ambiguous-share`, and the errors of the driver's config and connect.
   */
  // After SqlHost: a shared connection is registered with `connections` then, so the open it
  // makes for its first use is the connection's own (its state, its health check).
  @OnBootstrap({ after: [SqlHost] })
  async resolve(): Promise<void> {
    await knexes.$leyyo.verify();
  }

  /**
   * Waits for the knexes attached after `resolve` (inside a bootstrap or a ready hook):
   * each opens or shares its connection as it is attached, and one that fails stops the start
   * here. Runs at `ready` and again at `verify`, after every ready hook; one attached later still
   * resolves at once, its failure logged as an error.
   * @throws {DeveloperError} the errors of `resolve`.
   */
  @OnReady()
  @OnVerify()
  async resolveLate(call?: HookCall): Promise<void> {
    await knexes.$leyyo.verifyLate(call?.stage !== 'ready');
  }

  /** Closes the connections the knexes own; shared ones close with their own lifecycle. */
  @OnShutdown()
  async close(): Promise<void> {
    await knexes.$leyyo.close();
  }
}
