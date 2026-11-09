import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { DeveloperError } from '@leyyo/core';
import type { SqlBase } from '@leyyo/sql';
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
export interface SqlKyselyDriver {
  create(name: string): {
    configure(value: object | string): { readonly $leyyo: { build(): SqlBase } };
  };
}

/** A database type: its driver package and the Kysely dialect over a connection of it. */
export interface SqlKyselyTypeEntry {
  /** The FQN of the driver's config, read when `.configure(type)` has no options. */
  readonly config: string;
  /** The driver package, named in the error when it is not installed. */
  readonly packageName: string;
  /** Loads the driver's class. */
  readonly load: () => Promise<SqlKyselyDriver>;
  /**
   * The dialect over the connection's own client; closing the Kysely instance never closes the
   * connection, which stays its owner's.
   */
  readonly dialectOf: (database: SqlBase) => Dialect;
}

/** The database types of the Kysely instances: `sqlKyselyTypes.register('cockroachdb', ...)`. */
export interface SqlKyselyTypeRegistry {
  /**
   * Registers a database type.
   * @throws {DeveloperError} `leyyo.sql.kysely.duplicate-type`.
   */
  register(type: string, entry: SqlKyselyTypeEntry): void;
  /** The entry of a type, or `undefined`. */
  find(type: string): SqlKyselyTypeEntry | undefined;
  /** The registered types. */
  list(): string[];
}

class SqlKyselyTypeRegistryImpl implements SqlKyselyTypeRegistry {
  private readonly _entries = new Map<string, SqlKyselyTypeEntry>();

  register(type: string, entry: SqlKyselyTypeEntry): void {
    if (this._entries.has(type)) {
      throw new DeveloperError(
        'leyyo.sql.kysely.duplicate-type',
        'A Kysely database type of this name is already registered',
        {
          type,
          hint: 'A type name picks one driver for every Kysely of the process; a second registration would replace the driver silently.',
          fix: `Register "${type}" once (a package registers its own type when it is imported), or register yours under another name: sqlKyselyTypes.register('my-${type}', { ... }).`,
        },
      );
    }
    this._entries.set(type, entry);
  }

  find(type: string): SqlKyselyTypeEntry | undefined {
    return this._entries.get(type);
  }

  list(): string[] {
    return [...this._entries.keys()];
  }
}

/** The database types of the Kysely instances. */
export const sqlKyselyTypes: SqlKyselyTypeRegistry = new SqlKyselyTypeRegistryImpl();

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
