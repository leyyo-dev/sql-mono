import {
  SqlLayerTypeRegistry,
  type SqlBase,
  type SqlLayerDriver,
  type SqlLayerTypeEntry,
} from '@leyyo/sql';
import type { SqlMssqlOptions } from '@leyyo/sql-mssql';
import type { SqlMysqlOptions } from '@leyyo/sql-mysql';
import type { SqlOracleOptions } from '@leyyo/sql-oracle';
import type { SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { SqlSqlite, SqlSqliteOptions } from '@leyyo/sql-sqlite';
import type { Knex } from 'knex';
import { SqlKnexLeasePool } from './lease-pool.ts';
import { SqlKnexSqliteClient } from './sqlite-client.ts';
import { KNEX_SPEC } from './spec.ts';

/**
 * The options of each database type, what `.configure(type, options)` takes. A package that
 * registers a type of its own adds it here:
 * `declare module '@leyyo/sql-knex' { interface SqlKnexTypes { cockroachdb: NewsqlCockroachdbOptions } }`.
 */
export interface SqlKnexTypes {
  postgres: SqlPostgresOptions;
  mysql: SqlMysqlOptions;
  mssql: SqlMssqlOptions;
  oracle: SqlOracleOptions;
  sqlite: SqlSqliteOptions;
}

/** A database type of the knexes: its type name. */
export type SqlKnexType = Extract<keyof SqlKnexTypes, string>;

/** The class of a driver as a knex uses it: `create(name)` and the setup chain. */
export type SqlKnexDriver = SqlLayerDriver;

/** What a knex knows of a database type. */
export interface SqlKnexTypeEntry extends SqlLayerTypeEntry {
  /** The knex client: its name, e.g. `pg`, or a client class of knex's. */
  readonly client: string | typeof Knex.Client;
  /** Whether knex runs on the connection's pool (`poolOf`); otherwise it only builds queries. */
  readonly isPooled: boolean;
  /**
   * What knex takes as its pool (`connectionPool`) when `isPooled`: the connection's `native` by
   * default, a pool of pg, mysql2 or oracledb. A type whose `native` is not such a pool gives one
   * here, e.g. a `SqlKnexLeasePool` over the connections it lends (MSSQL, SQLite).
   */
  readonly poolOf?: (database: SqlBase) => object;
}

/**
 * The database types the knexes know: `register(type, entry)` (a package does it for its own
 * driver, leyyo/newsql-mono; it creates nothing; `leyyo.sql.knex.duplicate-type` for a name
 * registered twice), `find(type)` and `list()`.
 */
export type SqlKnexTypeRegistry = SqlLayerTypeRegistry<SqlKnexTypeEntry>;

/** The database types of the knexes: `sqlKnexTypes.register('cockroachdb', { ... })`. */
export const sqlKnexTypes: SqlKnexTypeRegistry = new SqlLayerTypeRegistry<SqlKnexTypeEntry>(
  KNEX_SPEC,
);

sqlKnexTypes.register('postgres', {
  client: 'pg',
  isPooled: true,
  config: 'leyyo.sql.postgres.SqlPostgresConfig',
  packageName: '@leyyo/sql-postgres',
  load: async () => (await import('@leyyo/sql-postgres')).SqlPostgres,
});
sqlKnexTypes.register('mysql', {
  client: 'mysql2',
  isPooled: true,
  config: 'leyyo.sql.mysql.SqlMysqlConfig',
  packageName: '@leyyo/sql-mysql',
  load: async () => (await import('@leyyo/sql-mysql')).SqlMysql,
});
/** The part of an mssql `ConnectionPool` that lends its tedious connections. */
interface MssqlLender {
  acquire(): Promise<object>;
  release(connection: object): unknown;
}

sqlKnexTypes.register('mssql', {
  client: 'mssql',
  isPooled: true,
  // Knex runs on the tedious connections of the mssql pool, one per query or transaction.
  poolOf: (database) => {
    const pool = database.native as MssqlLender;
    return new SqlKnexLeasePool(async () => {
      const connection = await pool.acquire();
      return { connection, release: () => pool.release(connection) };
    });
  },
  config: 'leyyo.sql.mssql.SqlMssqlConfig',
  packageName: '@leyyo/sql-mssql',
  load: async () => (await import('@leyyo/sql-mssql')).SqlMssql,
});
sqlKnexTypes.register('oracle', {
  client: 'oracledb',
  isPooled: true,
  config: 'leyyo.sql.oracle.SqlOracleConfig',
  packageName: '@leyyo/sql-oracle',
  load: async () => (await import('@leyyo/sql-oracle')).SqlOracle,
});
sqlKnexTypes.register('sqlite', {
  client: SqlKnexSqliteClient,
  isPooled: true,
  // Knex holds the one database of the connection per query or transaction, in its queue.
  poolOf: (database) =>
    new SqlKnexLeasePool(async () => {
      const lease = await (database as SqlSqlite).lease();
      return { connection: lease.native, release: lease.release };
    }),
  config: 'leyyo.sql.sqlite.SqlSqliteConfig',
  packageName: '@leyyo/sql-sqlite',
  load: async () => (await import('@leyyo/sql-sqlite')).SqlSqlite,
});
