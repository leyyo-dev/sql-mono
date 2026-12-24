import { config, developerWarnings, logger, testResets } from '@leyyo/core';
import { migrateRunner } from '@leyyo/migrate';
import { sqls, type SqlBase } from '@leyyo/sql';
import { sqlArea } from './area.ts';
import { SqlMigrateConfig, SqlSeedConfig } from './config.ts';

const log = logger.named('leyyo.sql-migrate.SqlStartRuns');

/**
 * The steps that run at start (`SQL_MIGRATE_ON_START`, `SQL_SEED_ON_START`), and which attached
 * connections had theirs: a connection attached after a pass (inside a bootstrap hook that runs
 * after `SqlMigrateHost`, or a ready hook) gets them in the next one, its migrations always before
 * its seeds (record-39). Internal to `@leyyo/sql-migrate`.
 */
export interface SqlStartRuns {
  /**
   * Forgets which connections had their steps, and that a start ended; a start begins with it.
   */
  reset(): void;
  /**
   * Asks the pool to tell of every connection attached from now on (`observe` of its watch): one
   * attached once the start ended (`finish`) gets no steps, and is warned of once
   * (`leyyo.sql.migrate.late.source`). `SqlHost` ends it as it stops.
   */
  watchLate(): void;
  /** The last pass of the start ran: a connection attached from now on gets no steps. */
  finish(): void;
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

  /** Whether the last pass of the start ran: nothing runs by itself from then on. */
  private _isFinished = false;

  reset(): void {
    this._migrated.clear();
    this._seeded.clear();
    this._isFinished = false;
  }

  watchLate(): void {
    sqls.$leyyo.watch.observe(this._warnLate, (e) => {
      log.error('The warning of a SQL connection attached after the start failed', e);
    });
  }

  finish(): void {
    this._isFinished = true;
  }

  /**
   * Says once per connection that one attached while the application runs got none of the steps
   * the start gives; nothing is run and no connection is opened for it. A field, so the same
   * function observes once however often the host starts.
   */
  private readonly _warnLate = (database: SqlBase): void => {
    if (!this._isFinished) {
      // Attached during the start: the next pass takes it.
      return;
    }
    const skipped = [
      ...(config.get(SqlMigrateConfig).onStart ? ['migrations'] : []),
      ...(config.get(SqlSeedConfig).onStart ? ['seeds'] : []),
    ];
    if (skipped.length === 0) {
      // Nothing runs at start either (the check of the history alone is not worth a warning).
      return;
    }
    developerWarnings.warn(
      'leyyo.sql.migrate.late.source',
      `The SQL connection ${database.name} (${database.tech}) was attached after the start: its ${skipped.join(' and ')} did not run`,
      {
        connection: database.name,
        driver: database.tech,
        skipped,
        hint: 'The steps of the start (SQL_MIGRATE_ON_START, SQL_SEED_ON_START) run for the connections attached before the start ended; one attached while the application runs gets none, and nothing counted its pending steps: that needs its history, so an open connection.',
        fix: `Call await sqlMigrate.migrate(['--${database.tech}', '${database.name}']) (and sqlMigrate.seed with the same arguments) after the attach, or attach the connection in a bootstrap or ready hook, where the start runs them.`,
      },
    );
  };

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
