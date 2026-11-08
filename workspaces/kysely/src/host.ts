import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { kyselies, type SqlKyselyPoolImpl } from './kysely.ts';

// The pool with the methods the package uses itself.
const kyselyPool = kyselies as SqlKyselyPoolImpl;

/**
 * Makes the connection of every Kysely instance at bootstrap and closes the ones the Kysely instances own at
 * shutdown. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlKyselyHost {
  /**
   * Opens or shares the connection of every attached Kysely instance; one that fails stops the start.
   * @throws {DeveloperError} `leyyo.sql.kysely.not-attached`, `leyyo.sql.kysely.missing-driver`,
   * `leyyo.sql.ambiguous-share`, and the errors of the driver's config and connect.
   */
  @OnBootstrap()
  async resolve(): Promise<void> {
    await kyselyPool.verify();
  }

  /** Closes the connections the Kysely instances own; shared ones close with their own lifecycle. */
  @OnShutdown()
  async close(): Promise<void> {
    await kyselyPool.close();
  }
}
