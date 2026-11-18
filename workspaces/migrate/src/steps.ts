import { DeveloperError, EnvironmentItems, type Environment } from '@leyyo/core';
import type { SqlBase } from '@leyyo/sql';

/** What a step is: a schema change (`migration`) or the starting data of an environment (`seed`). */
export type SqlMigrateKind = 'migration' | 'seed';

/** A migration written in code: `migrations.define({ ... })`. */
export interface MigrationSpec {
  /** The name of the connection (`sqls.get(name)`); `main` for the default one. */
  readonly connection: string;
  /** The order of the step among the migrations of the connection, SQL files included; a whole number from 1. */
  readonly version: number;
  /** A short name for the history and the logs (`fill-totals`). */
  readonly name: string;
  /**
   * Does the change. Its statements run in the transaction of the step where the database rolls
   * back DDL (PostgreSQL, SQL Server, SQLite): `db.execute` joins it.
   */
  up(db: SqlBase): Promise<void>;
}

/** A seed written in code: `seeds.define({ ... })`. */
export interface SeedSpec {
  /** The name of the connection (`sqls.get(name)`); `main` for the default one. */
  readonly connection: string;
  /** The environments (`DEPLOY_ENV`) the seed runs in; at least one. */
  readonly environments: readonly Environment[];
  /** The order of the step among the seeds of the connection, SQL files included; a whole number from 1. */
  readonly version: number;
  /** A short name for the history and the logs (`default-roles`). */
  readonly name: string;
  /**
   * Writes the data. It runs once every connection is open and the container is ready, so it may
   * `inject()` a repository; its statements on `db` run in the transaction of the step where the
   * database rolls back DDL.
   */
  run(db: SqlBase): Promise<void>;
}

/**
 * A step as the engine runs it: from a SQL file (`sql` and its `checksum`) or from code (`run`).
 * @internal
 */
export interface MigrateStep<D> {
  readonly kind: SqlMigrateKind;
  readonly connection: string;
  readonly version: number;
  readonly name: string;
  /** Where it comes from, for the errors: the file path, or `code`. */
  readonly origin: string;
  /** The statements of a SQL file; `undefined` for a step in code. */
  readonly sql?: string;
  /** The SHA-256 of a SQL file, in hex; `undefined` for a step in code. */
  readonly checksum?: string;
  /** The work of a step in code. */
  readonly run?: (db: D) => Promise<void>;
}

const CONNECTION = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The steps defined in code, of one kind. */
class StepBookImpl<S> {
  private readonly _steps: MigrateStep<SqlBase>[] = [];
  private readonly _environments = new Map<MigrateStep<SqlBase>, readonly Environment[]>();

  constructor(
    private readonly _kind: SqlMigrateKind,
    private readonly _environmentsOf: (spec: S) => readonly Environment[] | undefined,
    private readonly _toStep: (spec: S) => MigrateStep<SqlBase>,
  ) {}

  define(spec: S): void {
    const step = this._toStep(spec);
    const where = `${this._kind} ${String(step.version)} of ${step.connection}`;
    const fail = (field: string, fix: string): never => {
      throw new DeveloperError('leyyo.sql.migrate.invalid-step', `Invalid ${field} in ${where}`, {
        kind: this._kind,
        connection: step.connection,
        version: step.version,
        field,
        hint: 'A step is kept in the history by its connection, kind and version, so they must be exact.',
        fix,
      });
    };
    if (!CONNECTION.test(step.connection)) {
      fail(
        'connection',
        'Give the kebab-case name of an attached connection, `main` for the default.',
      );
    }
    if (!Number.isSafeInteger(step.version) || step.version < 1) {
      fail('version', 'Give a whole number from 1.');
    }
    if (step.name.trim() === '') {
      fail('name', 'Give a short name, such as `fill-totals`.');
    }
    if (typeof step.run !== 'function') {
      fail('run', 'Give the work of the step as an async function of the connection.');
    }
    const environments = this._environmentsOf(spec);
    if (environments !== undefined) {
      if (
        environments.length === 0 ||
        environments.some((e) => !(EnvironmentItems as readonly string[]).includes(e))
      ) {
        fail('environments', `Give one or more of ${EnvironmentItems.join(', ')}.`);
      }
      this._environments.set(step, environments);
    }
    this._steps.push(step);
  }

  list(connection: string, environment?: Environment): readonly MigrateStep<SqlBase>[] {
    return this._steps.filter(
      (s) =>
        s.connection === connection &&
        (environment === undefined || this._environments.get(s)?.includes(environment) !== false),
    );
  }

  $testReset(): void {
    this._steps.length = 0;
    this._environments.clear();
  }
}

/** The migrations written in code. */
export interface Migrations {
  /**
   * Adds a migration of a connection; it runs with the SQL files of the connection, by version.
   * @throws {DeveloperError} `leyyo.sql.migrate.invalid-step` for a wrong connection name,
   * version, name or work.
   */
  define(spec: MigrationSpec): void;
  /**
   * The migrations of a connection, in the order they were defined.
   * @internal
   */
  list(connection: string): readonly MigrateStep<SqlBase>[];
  /** Forgets every migration defined in code. Only for tests. */
  $testReset(): void;
}

/** The seeds written in code. */
export interface Seeds {
  /**
   * Adds a seed of a connection for some environments; it runs with the SQL files of the
   * connection and the environment, by version.
   * @throws {DeveloperError} `leyyo.sql.migrate.invalid-step` for a wrong connection name,
   * environment, version, name or work.
   */
  define(spec: SeedSpec): void;
  /**
   * The seeds of a connection for an environment, in the order they were defined.
   * @internal
   */
  list(connection: string, environment: Environment): readonly MigrateStep<SqlBase>[];
  /** Forgets every seed defined in code. Only for tests. */
  $testReset(): void;
}

/** The migrations written in code: `migrations.define({ connection, version, name, up })`. */
export const migrations: Migrations = new StepBookImpl<MigrationSpec>(
  'migration',
  () => undefined,
  (spec) => ({
    kind: 'migration',
    connection: spec.connection,
    version: spec.version,
    name: spec.name,
    origin: 'code',
    run: (db) => spec.up(db),
  }),
);

/** The seeds written in code: `seeds.define({ connection, environments, version, name, run })`. */
export const seeds: Seeds = new StepBookImpl<SeedSpec>(
  'seed',
  (spec) => spec.environments,
  (spec) => ({
    kind: 'seed',
    connection: spec.connection,
    version: spec.version,
    name: spec.name,
    origin: 'code',
    run: (db) => spec.run(db),
  }),
);
