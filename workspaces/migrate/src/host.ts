import { Injectable, OnBootstrap, OnVerify, tasks } from '@leyyo/core';
import { migrateHooks } from '@leyyo/migrate';
import { SQL_MAX_TIMER_MS, SqlHost } from '@leyyo/sql';
import { sqlStartRuns } from './start-runs.ts';

/**
 * Applies the migrations at bootstrap when `SQL_MIGRATE_ON_START` is on: after `SqlHost` opened the
 * connections, before the ready stage, where servers start to listen. With it off, it checks them
 * instead (`SQL_MIGRATE_SHOULD_CHECK`, on by default): a step the history has and the code does not
 * is a warning, so a pod of an older image says its schema is ahead of it. A connection attached
 * after it ran gets the same during the start: one attached inside a later bootstrap hook before
 * the seeds, at the end of bootstrap; one attached inside a ready hook at `verify`, before the
 * application counts as running. One attached while the application runs gets none: the
 * application calls `sqlMigrate.migrate(['--<tech>', name])` itself, and a developer warning says
 * so once per connection (`leyyo.sql.migrate.late-source`). A run of `leyyo run` skips
 * all of it; the task does its own work. Joins the application when the package is imported.
 */
@Injectable()
export class SqlMigrateHost {
  /**
   * Applies the pending migrations of every attached connection, when asked to; checks them
   * against the history otherwise.
   */
  @OnBootstrap({ after: [SqlHost], timeoutMs: SQL_MAX_TIMER_MS })
  async migrate(): Promise<void> {
    sqlStartRuns.reset();
    if (tasks.isTask) {
      return;
    }
    sqlStartRuns.watchLate();
    await sqlStartRuns.migrate();
  }

  /**
   * Applies the pending migrations of the connections attached inside a ready hook (or checks
   * them), after every ready hook; a failing one stops the start, as at bootstrap.
   * @throws {BaseError} the errors of `migrate`.
   */
  @OnVerify({ after: [SqlHost], timeoutMs: SQL_MAX_TIMER_MS })
  async migrateLate(): Promise<void> {
    await sqlStartRuns.migrate();
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `SQL_SEED_ON_START` is on: after
 * the migrations and every other bootstrap hook (but the seeds of the other areas), before the ready stage, where servers start to
 * listen. A connection attached inside a bootstrap hook after `SqlMigrateHost` ran is migrated
 * here first (whether the seeds are on or not), one attached inside a ready hook is migrated and
 * seeded at `verify`. A run of `leyyo run` skips it. Joins the application when the package is
 * imported.
 */
@Injectable()
export class SqlSeedHost {
  /**
   * Applies the pending migrations of the connections attached since `SqlMigrateHost` ran, then
   * the pending seeds of every attached connection, when asked to.
   */
  @OnBootstrap(migrateHooks.seedHook(() => SqlSeedHost, SQL_MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask) {
      await sqlStartRuns.seed();
    }
  }

  /**
   * Applies the pending seeds of the connections attached inside a ready hook, after their
   * migrations; a failing one stops the start.
   * @throws {BaseError} the errors of `seed`.
   */
  @OnVerify({ after: [SqlMigrateHost], timeoutMs: SQL_MAX_TIMER_MS })
  async seedLate(): Promise<void> {
    await sqlStartRuns.seed();
    // The last pass: a connection attached from here on is warned of, never migrated.
    sqlStartRuns.finish();
  }
}
