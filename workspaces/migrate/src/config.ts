import { Config, Field } from '@leyyo/core';

/** The FQN of `SqlMigrateConfig`. */
export const SQL_MIGRATE_CONFIG = 'leyyo.sql.migrate.SqlMigrateConfig';

/** The FQN of `SqlSeedConfig`. */
export const SQL_SEED_CONFIG = 'leyyo.sql.migrate.SqlSeedConfig';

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
