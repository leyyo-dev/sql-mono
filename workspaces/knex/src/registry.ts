import { createRequire } from 'node:module';
import {
  SqlLayerTypeRegistry,
  SqlUnavailableError,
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
  /**
   * The connection of the open transaction of the running call (`@Transactional`,
   * `database.transaction(...)`), in the form knex's client runs on, `undefined` outside one:
   * what `database.activeNative()` gives, or what knex takes of it. A type that gives it joins:
   * inside the transaction knex runs on that connection, so its statements commit and roll back
   * with it, and a knex transaction is a savepoint of it. A type without it stays outside. `client`
   * is the client of the knex, for a type whose connections knex prepares itself.
   */
  readonly heldOf?: (database: SqlBase, client: Knex.Client) => object | undefined;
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
  // pg's `PoolClient`, as knex takes it of the pool.
  heldOf: (database) => database.activeNative() as object | undefined,
  config: 'leyyo.sql.postgres.SqlPostgresConfig',
  packageName: '@leyyo/sql-postgres',
  load: async () => (await import('@leyyo/sql-postgres')).SqlPostgres,
});
sqlKnexTypes.register('mysql', {
  client: 'mysql2',
  isPooled: true,
  // The callback connection under the `PoolConnection` of mysql2/promise: knex runs on that one.
  heldOf: (database) =>
    (database.activeNative() as { readonly connection: object } | undefined)?.connection,
  config: 'leyyo.sql.mysql.SqlMysqlConfig',
  packageName: '@leyyo/sql-mysql',
  load: async () => (await import('@leyyo/sql-mysql')).SqlMysql,
});
/** What knex adds to an oracledb connection it runs on, and reads of it. */
interface KnexOracleUtils {
  monkeyPatchConnection(connection: object, client: object): void;
}

/** The oracledb client of knex, as the joining calls it. */
interface KnexOracleClient {
  checkVersion(connection: object): unknown;
}

// The dialects of knex have no exports map, so their modules are required by path, when used.
const requireDialect = createRequire(import.meta.url);

/** The connection of each open Oracle transaction as knex takes it. */
const oracleHeld = new WeakMap<object, object>();

/**
 * The oracledb connection of an open transaction as knex runs on it: knex prepares every
 * connection it acquires (its own `executeAsync`, `commitAsync`, `rollbackAsync`) and commits after
 * each statement outside a transaction of its own, and after each of its transactions. Here what
 * knex adds stays on a stand-in, never on the connection, and its commit, rollback and close do
 * nothing: the transaction ends where it began. A knex transaction inside is a savepoint, which
 * knex rolls back to by statement.
 */
function oracleHeldOf(connection: object, client: object): object {
  let held = oracleHeld.get(connection);
  if (held === undefined) {
    const added = new Map<PropertyKey, unknown>();
    const stand = new Proxy(connection, {
      get(target, key) {
        if (added.has(key)) {
          return added.get(key);
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
      set(_target, key, value) {
        added.set(key, value);
        return true;
      },
    });
    const utils = requireDialect('knex/lib/dialects/oracledb/utils') as KnexOracleUtils;
    utils.monkeyPatchConnection(stand, client);
    const nothing = (): Promise<void> => Promise.resolve();
    added.set('commitAsync', nothing);
    added.set('rollbackAsync', nothing);
    added.set('close', nothing);
    // The limits knex takes from the server's version, as at its own acquire.
    (client as KnexOracleClient).checkVersion(stand);
    oracleHeld.set(connection, stand);
    held = stand;
  }
  return held;
}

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
  // The tedious connection the mssql `Transaction` holds: knex runs on that one. One connection
  // runs one request at a time, so the statements of the knex and of the connection are awaited
  // one after the other inside the transaction.
  heldOf: (database) => {
    const tx = database.activeNative() as
      { readonly _acquiredConnection?: object | null } | undefined;
    if (tx === undefined) {
      return undefined;
    }
    if (tx._acquiredConnection === undefined || tx._acquiredConnection === null) {
      // The server ended the transaction: on the pool the statement would run outside it.
      throw new SqlUnavailableError({
        connection: database.name,
        driver: database.tech,
        op: 'acquire',
      });
    }
    return tx._acquiredConnection;
  },
  config: 'leyyo.sql.mssql.SqlMssqlConfig',
  packageName: '@leyyo/sql-mssql',
  load: async () => (await import('@leyyo/sql-mssql')).SqlMssql,
});
sqlKnexTypes.register('oracle', {
  client: 'oracledb',
  isPooled: true,
  heldOf: (database, client) => {
    const connection = database.activeNative() as object | undefined;
    return connection === undefined ? undefined : oracleHeldOf(connection, client);
  },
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
  // The database the transaction holds; a lease would wait for the transaction it runs in.
  heldOf: (database) => database.activeNative() as object | undefined,
  config: 'leyyo.sql.sqlite.SqlSqliteConfig',
  packageName: '@leyyo/sql-sqlite',
  load: async () => (await import('@leyyo/sql-sqlite')).SqlSqlite,
});
