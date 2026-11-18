import {
  config,
  Injectable,
  OnBootstrap,
  registry,
  tasks,
  type HookOptions,
  type KeyRef,
} from '@leyyo/core';
import { SQL_MAX_TIMER_MS, SqlHost } from '@leyyo/sql';
import { SqlMigrateConfig, SqlSeedConfig } from './config.ts';
import { sqlMigrate } from './runner.ts';

/**
 * Applies the migrations at bootstrap when `SQL_MIGRATE_ON_START` is on: after `SqlHost` opened the
 * connections, before the ready stage, where servers start to listen. A run of `leyyo run` skips
 * it; the task does its own work. Joins the application when the package is imported.
 */
@Injectable()
export class SqlMigrateHost {
  /** Applies the pending migrations of every attached connection, when asked to. */
  @OnBootstrap({ after: [SqlHost], timeoutMs: SQL_MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (!tasks.isTask && config.get(SqlMigrateConfig).onStart) {
      await sqlMigrate.migrate();
    }
  }
}

// The seeds run after every other hook of the bootstrap stage: every connection of the
// application is open and the container ready, so a seed in code may inject a repository. The
// list is read when the stage runs, so it holds the classes loaded by then.
const SEED_HOOK: HookOptions = {
  timeoutMs: SQL_MAX_TIMER_MS,
  get after(): readonly KeyRef[] {
    const def = registry.getDefinition('leyyo.core.OnBootstrap');
    return def === undefined ? [] : registry.classesBy(def).filter((c) => c !== SqlSeedHost);
  },
};

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `SQL_SEED_ON_START` is on: after
 * the migrations and every other bootstrap hook, before the ready stage, where servers start to
 * listen. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class SqlSeedHost {
  /** Applies the pending seeds of every attached connection, when asked to. */
  @OnBootstrap(SEED_HOOK)
  async seed(): Promise<void> {
    if (!tasks.isTask && config.get(SqlSeedConfig).onStart) {
      await sqlMigrate.seed();
    }
  }
}
