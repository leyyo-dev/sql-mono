import { migrateRunner, type MigrateReport } from '@leyyo/migrate';
import { sqlArea } from './area.ts';

/** Runs the migrations and the seeds of the attached SQL connections. */
export interface SqlMigrate {
  /**
   * Applies the pending migrations: of the connections `args` names (`--<tech> [name]`, repeated;
   * the name `main` when it is left out), or of every attached connection that has migrations.
   * The connections run one after another; each holds its database's lock while it runs.
   * @throws {DeveloperError} `leyyo.migrate.invalid-args`, `leyyo.migrate.unknown-connection`,
   * `leyyo.migrate.duplicate-version`, `leyyo.migrate.changed-checksum`,
   * `leyyo.migrate.invalid-file`, `leyyo.sql.migrate.unsupported-tech`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  migrate(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Applies the pending seeds of `DEPLOY_ENV` (`deployment.environment`), selected as `migrate`
   * selects. Run it after the migrations, with every connection open and the container ready.
   * @throws {DeveloperError} the developer errors of `migrate`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  seed(args?: readonly string[]): Promise<readonly MigrateReport[]>;
}

class SqlMigrateImpl implements SqlMigrate {
  migrate(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(sqlArea, 'migration', args);
  }

  seed(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(sqlArea, 'seed', args);
  }
}

/** The migrations and the seeds of the attached SQL connections. */
export const sqlMigrate: SqlMigrate = new SqlMigrateImpl();

// `leyyo run sql.migrate` and `leyyo run sql.seed` (`leyyo migrate`, `leyyo seed`); a task runs
// after the bootstrap stage, with every connection open and the container ready.
migrateRunner.defineTasks(sqlArea);
