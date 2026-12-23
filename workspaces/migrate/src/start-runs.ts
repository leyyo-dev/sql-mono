import { config, testResets } from '@leyyo/core';
import { migrateRunner } from '@leyyo/migrate';
import { sqls, type SqlBase } from '@leyyo/sql';
import { sqlArea } from './area.ts';
import { SqlMigrateConfig, SqlSeedConfig } from './config.ts';

/**
 * The steps that run at start (`SQL_MIGRATE_ON_START`, `SQL_SEED_ON_START`), and which attached
 * connections had theirs: a connection attached after a pass (inside a bootstrap hook that runs
 * after `SqlMigrateHost`, or a ready hook) gets them in the next one, its migrations always before
 * its seeds (record-39). Internal to `@leyyo/sql-migrate`.
 */
export interface SqlStartRuns {
  /** Forgets which connections had their steps; a start begins with it. */
  reset(): void;
  /**
   * Applies the pending migrations of the attached connections that had no pass yet, when
   * `SQL_MIGRATE_ON_START` is on; checks them against the history otherwise
   * (`SQL_MIGRATE_SHOULD_CHECK`).
   * @throws {BaseError} the errors of `sqlMigrate.migrate()` and `sqlMigrate.check()`.
   */
  migrate(): Promise<void>;
  /**
   * Applies the pending seeds of the attached connections that had no pass yet, when
   * `SQL_SEED_ON_START` is on; their migrations first.
   * @throws {BaseError} the errors of `sqlMigrate.migrate()` and `sqlMigrate.seed()`.
   */
  seed(): Promise<void>;
}

class SqlStartRunsImpl implements SqlStartRuns {
  /** The connections whose migrations ran, or were checked, in this start. */
  private readonly _migrated = new Set<SqlBase>();
  /** The connections whose seeds ran in this start. */
  private readonly _seeded = new Set<SqlBase>();

  reset(): void {
    this._migrated.clear();
    this._seeded.clear();
  }

  async migrate(): Promise<void> {
    const list = sqls.list().filter((d) => !this._migrated.has(d));
    if (list.length === 0) {
      return;
    }
    const options = config.get(SqlMigrateConfig);
    const area = { ...sqlArea, connections: () => list };
    if (options.onStart) {
      await migrateRunner.run(area, 'migration');
    } else if (options.shouldCheck) {
      await migrateRunner.check(area, 'migration');
    }
    list.forEach((d) => this._migrated.add(d));
  }

  async seed(): Promise<void> {
    // A connection attached since the migrations ran is migrated before it is seeded.
    await this.migrate();
    if (!config.get(SqlSeedConfig).onStart) {
      return;
    }
    const list = sqls.list().filter((d) => !this._seeded.has(d));
    if (list.length === 0) {
      return;
    }
    await migrateRunner.run({ ...sqlArea, connections: () => list }, 'seed');
    list.forEach((d) => this._seeded.add(d));
  }
}

/** The steps of the start, connection by connection. */
export const sqlStartRuns: SqlStartRuns = new SqlStartRunsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql-migrate.sqlStartRuns', () => {
  sqlStartRuns.reset();
});
