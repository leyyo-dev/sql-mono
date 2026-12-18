import { config, Injectable, OnBootstrap, tasks } from '@leyyo/core';
import { migrateHooks } from '@leyyo/migrate';
import { SQL_MAX_TIMER_MS, SqlHost } from '@leyyo/sql';
import { SqlMigrateConfig, SqlSeedConfig } from './config.ts';
import { sqlMigrate } from './runner.ts';

/**
 * Applies the migrations at bootstrap when `SQL_MIGRATE_ON_START` is on: after `SqlHost` opened the
 * connections, before the ready stage, where servers start to listen. With it off, it checks them
 * instead (`SQL_MIGRATE_SHOULD_CHECK`, on by default): a step the history has and the code does not
 * is a warning, so a pod of an older image says its schema is ahead of it. A run of `leyyo run` skips both; the task does its own work.
 * Joins the application when the package is imported.
 */
@Injectable()
export class SqlMigrateHost {
  /**
   * Applies the pending migrations of every attached connection, when asked to; checks them
   * against the history otherwise.
   */
  @OnBootstrap({ after: [SqlHost], timeoutMs: SQL_MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (tasks.isTask) {
      return;
    }
    const options = config.get(SqlMigrateConfig);
    if (options.onStart) {
      await sqlMigrate.migrate();
    } else if (options.shouldCheck) {
      await sqlMigrate.check();
    }
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `SQL_SEED_ON_START` is on: after
 * the migrations and every other bootstrap hook (but the seeds of the other areas), before the ready stage, where servers start to
 * listen. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class SqlSeedHost {
  /** Applies the pending seeds of every attached connection, when asked to. */
  @OnBootstrap(migrateHooks.seedHook(() => SqlSeedHost, SQL_MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask && config.get(SqlSeedConfig).onStart) {
      await sqlMigrate.seed();
    }
  }
}
