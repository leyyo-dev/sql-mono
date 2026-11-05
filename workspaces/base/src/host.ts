import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { sqls, type SqlPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = sqls as SqlPoolImpl;

/**
 * Puts the SQL connections into the lifecycle: they open at bootstrap and close at shutdown.
 * Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlHost {
  /**
   * Opens every attached connection; one that fails stops the start.
   * @throws {DeveloperError} `leyyo.sql.not-attached` when a setup was never attached.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    databasePool.verify();
    await Promise.all(databasePool.list().map((d) => d.connect()));
  }

  /** Closes every connection; one that fails to close does not keep the others open. */
  @OnShutdown()
  async close(): Promise<void> {
    await Promise.allSettled(databasePool.list().map((d) => d.close()));
  }
}
