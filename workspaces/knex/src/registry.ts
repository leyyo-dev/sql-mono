import { DeveloperError } from '@leyyo/core';
import type { SqlBase } from '@leyyo/sql';
import type { SqlMssqlOptions } from '@leyyo/sql-mssql';
import type { SqlMysqlOptions } from '@leyyo/sql-mysql';
import type { SqlOracleOptions } from '@leyyo/sql-oracle';
import type { SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { SqlSqliteOptions } from '@leyyo/sql-sqlite';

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
export interface SqlKnexDriver {
  create(name: string): {
    configure(value: object | string): { readonly $leyyo: { build(): SqlBase } };
  };
}

/** What a knex knows of a database type. */
export interface SqlKnexTypeEntry {
  /** The knex client, e.g. `pg`. */
  readonly client: string;
  /** Whether knex runs on the connection's own pool; otherwise it only builds queries. */
  readonly isPooled: boolean;
  /** The FQN of the driver's config, read when `.configure(type)` gives no options. */
  readonly config: string;
  /** The npm package of the driver, for messages. */
  readonly packageName: string;
  /** Loads the driver at bootstrap; the driver is an optional peer of `@leyyo/sql-knex`. */
  readonly load: () => Promise<SqlKnexDriver>;
}

/** The database types the knexes know. */
export interface SqlKnexTypeRegistry {
  /**
   * Adds a type; a package does it for its own driver (leyyo/newsql-mono). It is not an attach:
   * it creates nothing.
   * @throws {DeveloperError} `leyyo.sql.knex.duplicate-type`.
   */
  register(type: string, entry: SqlKnexTypeEntry): void;
  /** The entry of a type, or `undefined`. */
  find(type: string): SqlKnexTypeEntry | undefined;
  /** The registered type names. */
  list(): string[];
}

/** The registry, with the drivers of leyyo/sql-mono. */
class SqlKnexTypeRegistryImpl implements SqlKnexTypeRegistry {
  private readonly _entries = new Map<string, SqlKnexTypeEntry>();

  register(type: string, entry: SqlKnexTypeEntry): void {
    if (this._entries.has(type)) {
      throw new DeveloperError(
        'leyyo.sql.knex.duplicate-type',
        'A knex database type of this name is already registered',
        {
          type,
          hint: 'A type name picks one driver for every knex of the process; a second registration would replace the driver silently.',
          fix: `Register "${type}" once (a package registers its own type when it is imported), or register yours under another name: sqlKnexTypes.register('my-${type}', { ... }).`,
        },
      );
    }
    this._entries.set(type, entry);
  }

  find(type: string): SqlKnexTypeEntry | undefined {
    return this._entries.get(type);
  }

  list(): string[] {
    return [...this._entries.keys()];
  }
}

/** The database types of the knexes: `sqlKnexTypes.register('cockroachdb', { ... })`. */
export const sqlKnexTypes: SqlKnexTypeRegistry = new SqlKnexTypeRegistryImpl();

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
sqlKnexTypes.register('mssql', {
  client: 'mssql',
  isPooled: false,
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
  client: 'better-sqlite3',
  isPooled: false,
  config: 'leyyo.sql.sqlite.SqlSqliteConfig',
  packageName: '@leyyo/sql-sqlite',
  load: async () => (await import('@leyyo/sql-sqlite')).SqlSqlite,
});
