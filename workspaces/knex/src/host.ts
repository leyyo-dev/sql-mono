import { Injectable, OnBootstrap } from '@leyyo/core';
import { knexes, type SqlKnexPoolImpl } from './knex.ts';

// The pool with the methods the package uses itself.
const knexPool = knexes as SqlKnexPoolImpl;

/**
 * Resolves the SQL connection of every knex at bootstrap. Joins the application when the package
 * is imported; never call it yourself.
 */
@Injectable()
export class SqlKnexHost {
  /**
   * Finds the connection of every attached knex; one that is missing stops the start.
   * @throws {DeveloperError} `leyyo.sql.knex.not-attached`, `leyyo.sql.not-found`,
   * `leyyo.sql.knex.not-a-database`.
   */
  @OnBootstrap()
  resolve(): void {
    knexPool.verify();
  }
}
