import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `SqlMigrateConfig`. */
export const SQL_MIGRATE_CONFIG = FQN.of('SqlMigrateConfig');

/** The FQN of `SqlSeedConfig`. */
export const SQL_SEED_CONFIG = FQN.of('SqlSeedConfig');

/** Whether the migrations run when the application starts, `SQL_MIGRATE_*`. */
@Config(SQL_MIGRATE_CONFIG, { prefix: 'SQL_MIGRATE' })
export class SqlMigrateConfig {
  /**
   * `SQL_MIGRATE_ON_START` (`leyyo start --migrate`): applies the pending migrations of every
   * attached connection at bootstrap, once its connection is open and before anything serves.
   */
  @Field('boolean')
  onStart = false;

  /**
   * `SQL_MIGRATE_SHOULD_CHECK`: with `onStart` off, reads the history of every attached connection
   * that has migrations at bootstrap, without the lock, and warns of a step the history has and the
   * code does not (a pod of an older image on a newer schema). It opens such a connection at
   * start; turn it off where a connection must stay closed until its first use (an edge runtime).
   */
  @Field('boolean')
  shouldCheck = true;

  /**
   * `SQL_MIGRATE_IS_ALL_OR_NOTHING`: a failing migration takes back the migrations the same run
   * applied before it, so a run applies all of its pending migrations or none (TypeORM's
   * `--transaction all`, Flyway's `group`). Only on a database that rolls back schema changes
   * (PostgreSQL, SQL Server, SQLite); on another the run is refused before its first step. Off by
   * default: the migrations applied before a failure stay applied. Seeds are not affected.
   */
  @Field('boolean')
  isAllOrNothing = false;
}

/** Whether the seeds run when the application starts, `SQL_SEED_*`. */
@Config(SQL_SEED_CONFIG, { prefix: 'SQL_SEED' })
export class SqlSeedConfig {
  /**
   * `SQL_SEED_ON_START` (`leyyo start --seed`): applies the pending seeds of `DEPLOY_ENV` on every
   * attached connection at the end of bootstrap, after the migrations, once every connection is
   * open and the container is ready, before anything serves.
   */
  @Field('boolean')
  onStart = false;
}
