import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { knexes, type SqlKnexPoolImpl } from './knex.ts';

// The pool with the methods the package uses itself.
const knexPool = knexes as SqlKnexPoolImpl;

/**
 * Makes the connection of every knex at bootstrap and closes the ones the knexes own at
 * shutdown. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlKnexHost {
  /**
   * Opens or shares the connection of every attached knex; one that fails stops the start.
   * @throws {DeveloperError} `leyyo.sql.knex.not-attached`, `leyyo.sql.knex.missing-driver`,
   * `leyyo.sql.ambiguous-share`, and the errors of the driver's config and connect.
   */
  @OnBootstrap()
  async resolve(): Promise<void> {
    await knexPool.verify();
  }

  /** Closes the connections the knexes own; shared ones close with their own lifecycle. */
  @OnShutdown()
  async close(): Promise<void> {
    await knexPool.close();
  }
}
