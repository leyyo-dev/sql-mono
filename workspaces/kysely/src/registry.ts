import {
  SqlLayerTypeRegistry,
  type SqlBase,
  type SqlLayerDriver,
  type SqlLayerTypeEntry,
} from '@leyyo/sql';
import type { SqlMysqlOptions } from '@leyyo/sql-mysql';
import type { SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { SqlSqlite, SqlSqliteOptions } from '@leyyo/sql-sqlite';
import {
  MysqlDialect,
  PostgresDialect,
  type Dialect,
  type MysqlPool,
  type PostgresPool,
} from 'kysely';
import { SqliteLeaseDialect } from './sqlite-lease.ts';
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
  // Through the connection's queue, never on its database directly (sqlite-lease.ts).
  dialectOf: (database) => new SqliteLeaseDialect(database as SqlSqlite),
});
