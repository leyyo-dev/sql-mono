import { createStepBooks, stepFiles, type MigrateArea } from '@leyyo/migrate';
import { sqls, type SqlBase } from '@leyyo/sql';
import { SqlMigrateTarget } from './migrate-target.ts';

const books = createStepBooks<SqlBase>('sql');

/**
 * The migrations written in code: `migrations.define({ connection, version, name, up })`; they run
 * with the SQL files of the connection, by version.
 */
export const migrations = books.migrations;

/**
 * The seeds written in code: `seeds.define({ connection, environments, version, name, run })`;
 * they run with the SQL seed files of the connection and the environment, by version.
 */
export const seeds = books.seeds;

/**
 * The SQL area of `@leyyo/migrate`: the attached connections of `@leyyo/sql`, their SQL files
 * (`migrations/{tech}/{connection}/V001__x.sql`, `seeds/{tech}/{connection}/{environment}/S001__x.sql`)
 * and the steps in code, run under the lock of each database.
 */
export const sqlArea: MigrateArea<SqlBase, SqlBase> = {
  area: 'sql',
  migrations,
  seeds,
  /** The attached connections of the area. */
  connections: () => sqls.list(),
  /** The target of a connection: its lock, its history and how a step runs. */
  target: (db) => new SqlMigrateTarget(db),
  /** The file steps of a connection. */
  files: (kind, db, environment) =>
    stepFiles.read(
      kind,
      db.name,
      environment === undefined ? [db.tech, db.name] : [db.tech, db.name, environment],
      'sql',
    ),
};
