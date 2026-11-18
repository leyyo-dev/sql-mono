import { CommonConfig, config, type Environment } from '@leyyo/core';
import { sqls, type SqlBase } from '@leyyo/sql';
import { migrateEngine, type SqlMigrateReport } from './engine.ts';
import { stepFiles } from './files.ts';
import { SqlMigrateTarget } from './sql-target.ts';
import { migrations, seeds, type MigrateStep, type SqlMigrateKind } from './steps.ts';

/** Runs the migrations and the seeds of the attached SQL connections. */
export interface SqlMigrate {
  /**
   * Applies the pending migrations: of the connections `args` names (`--<tech> [name]`, repeated;
   * the name `main` when it is left out), or of every attached connection that has migrations.
   * The connections run one after another; each holds its database's lock while it runs.
   * @throws {DeveloperError} `leyyo.sql.migrate.invalid-args`, `leyyo.sql.migrate.unknown-connection`,
   * `leyyo.sql.migrate.duplicate-version`, `leyyo.sql.migrate.changed-checksum`,
   * `leyyo.sql.migrate.invalid-file`, `leyyo.sql.migrate.unsupported-tech`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  migrate(args?: readonly string[]): Promise<readonly SqlMigrateReport[]>;
  /**
   * Applies the pending seeds of `DEPLOY_ENV` (`CommonConfig.deployEnv`), selected as `migrate`
   * selects. Run it after the migrations, with every connection open and the container ready.
   * @throws {DeveloperError} the developer errors of `migrate`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  seed(args?: readonly string[]): Promise<readonly SqlMigrateReport[]>;
}

class SqlMigrateImpl implements SqlMigrate {
  migrate(args: readonly string[] = []): Promise<readonly SqlMigrateReport[]> {
    return this._run('migration', args, 'sql.migrate');
  }

  seed(args: readonly string[] = []): Promise<readonly SqlMigrateReport[]> {
    return this._run('seed', args, 'sql.seed');
  }

  private async _run(
    kind: SqlMigrateKind,
    args: readonly string[],
    task: string,
  ): Promise<readonly SqlMigrateReport[]> {
    const environment = kind === 'seed' ? config.get(CommonConfig).deployEnv : undefined;
    const attached = sqls.list();
    const selected = migrateEngine.select(attached, args, task);
    const reports: SqlMigrateReport[] = [];
    for (const db of selected ?? attached) {
      const steps = this._stepsOf(kind, db, environment);
      if (selected === undefined && steps.length === 0) {
        continue;
      }
      reports.push(await migrateEngine.run(new SqlMigrateTarget(db), kind, steps));
    }
    return reports;
  }

  /** The SQL files and the steps in code of a connection, merged by version. */
  private _stepsOf(
    kind: SqlMigrateKind,
    db: SqlBase,
    environment: Environment | undefined,
  ): MigrateStep<SqlBase>[] {
    const files =
      environment === undefined
        ? stepFiles.read<SqlBase>(kind, db.name, [db.tech, db.name])
        : stepFiles.read<SqlBase>(kind, db.name, [db.tech, db.name, environment]);
    const code =
      environment === undefined ? migrations.list(db.name) : seeds.list(db.name, environment);
    return migrateEngine.merge(db, kind, [...files, ...code]);
  }
}

/** The migrations and the seeds of the attached SQL connections. */
export const sqlMigrate: SqlMigrate = new SqlMigrateImpl();
