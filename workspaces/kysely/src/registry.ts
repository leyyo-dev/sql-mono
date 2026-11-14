import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  SqlLayerTypeRegistry,
  type SqlBase,
  type SqlLayerDriver,
  type SqlLayerTypeEntry,
} from '@leyyo/sql';
import type { SqlMysqlOptions } from '@leyyo/sql-mysql';
import type { SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { SqlSqliteOptions } from '@leyyo/sql-sqlite';
import {
  MysqlDialect,
  PostgresDialect,
  SqliteDialect,
  type Dialect,
  type MysqlPool,
  type PostgresPool,
  type SqliteDatabase,
} from 'kysely';
import { KYSELY_SPEC } from './spec.ts';

/**
 * The options of each database type, by its name; a package that registers a type adds it here
 * with module augmentation.
 */
export interface SqlKyselyTypes {
  postgres: SqlPostgresOptions;
  mysql: SqlMysqlOptions;
  sqlite: SqlSqliteOptions;
}

/** A database type of `SqlKyselyTypes`. */
export type SqlKyselyType = Extract<keyof SqlKyselyTypes, string>;

/** What the layer needs of a SQL driver: its setup, to build a connection outside its pool. */
export type SqlKyselyDriver = SqlLayerDriver;

/** A database type: its driver package and the Kysely dialect over a connection of it. */
export interface SqlKyselyTypeEntry extends SqlLayerTypeEntry {
  /**
   * The dialect over the connection's own client; closing the Kysely instance never closes the
   * connection, which stays its owner's.
   */
  readonly dialectOf: (database: SqlBase) => Dialect;
}

/**
 * The database types of the Kysely instances: `register(type, entry)`
 * (`leyyo.sql.kysely.duplicate-type` for a name registered twice), `find(type)` and `list()`.
 */
export type SqlKyselyTypeRegistry = SqlLayerTypeRegistry<SqlKyselyTypeEntry>;

/** The database types of the Kysely instances: `sqlKyselyTypes.register('cockroachdb', ...)`. */
export const sqlKyselyTypes: SqlKyselyTypeRegistry = new SqlLayerTypeRegistry<SqlKyselyTypeEntry>(
  KYSELY_SPEC,
);

/** A `pg` pool Kysely may use but never end. */
function keptPostgresPool(pool: PostgresPool): PostgresPool {
  return {
    connect: () => pool.connect(),
    end: () => Promise.resolve(),
    options: pool.options,
  };
}

/** The callback pool under a `mysql2/promise` pool, which Kysely may use but never end. */
function keptMysqlPool(promisePool: { readonly pool: MysqlPool }): MysqlPool {
  const pool = promisePool.pool;
  return {
    getConnection: (callback) => {
      pool.getConnection(callback);
    },
    end: (callback) => {
      callback(undefined);
    },
  };
}

/** A `node:sqlite` database in the shape Kysely's SQLite dialect takes; closing it does nothing. */
function sqliteOf(database: DatabaseSync): SqliteDatabase {
  return {
    close: () => undefined,
    prepare: (sql) => {
      const statement = database.prepare(sql);
      const args = (parameters: readonly unknown[]): SQLInputValue[] =>
        parameters as SQLInputValue[];
      return {
        reader: statement.columns().length > 0,
        all: (parameters) => statement.all(...args(parameters)),
        run: (parameters) => statement.run(...args(parameters)),
        iterate: (parameters) => statement.iterate(...args(parameters)),
      };
    },
  };
}

sqlKyselyTypes.register('postgres', {
  config: 'leyyo.sql.postgres.SqlPostgresConfig',
  packageName: '@leyyo/sql-postgres',
  load: async () => (await import('@leyyo/sql-postgres')).SqlPostgres,
  dialectOf: (database) =>
    new PostgresDialect({ pool: keptPostgresPool(database.native as PostgresPool) }),
});
sqlKyselyTypes.register('mysql', {
  config: 'leyyo.sql.mysql.SqlMysqlConfig',
  packageName: '@leyyo/sql-mysql',
  load: async () => (await import('@leyyo/sql-mysql')).SqlMysql,
  dialectOf: (database) =>
    new MysqlDialect({ pool: keptMysqlPool(database.native as { pool: MysqlPool }) }),
});
sqlKyselyTypes.register('sqlite', {
  config: 'leyyo.sql.sqlite.SqlSqliteConfig',
  packageName: '@leyyo/sql-sqlite',
  load: async () => (await import('@leyyo/sql-sqlite')).SqlSqlite,
  dialectOf: (database) =>
    new SqliteDialect({ database: sqliteOf(database.native as DatabaseSync) }),
});
