import { errorMonitor, type EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  SqlLayerTypeRegistry,
  SqlUnavailableError,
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
  type MysqlPoolConnection,
  type MysqlQueryResult,
  type PostgresPool,
  type PostgresPoolClient,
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
  /**
   * Whether the dialect joins the open transaction of the connection (`@Transactional`,
   * `database.transaction(...)`): while one is open, what it acquires is the client that holds it
   * (`database.activeNative()`), and it gives that client back to nobody. The statements of Kysely
   * then commit and roll back with the transaction, and a Kysely transaction is a savepoint of it.
   */
  readonly isJoining?: boolean;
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

/**
 * A `pg` pool Kysely may use but never end. Ending it rejects the checkouts still waiting for a
 * client with `SqlUnavailableError` (`op: 'acquire'`), and a client that comes after that is given
 * back to the pool unused.
 */
function keptPostgresPool(database: SqlBase): PostgresPool {
  const pool = database.native as PostgresPool;
  const pending = new Set<(error: unknown) => void>();
  let isEnded = false;
  const unavailable = (): SqlUnavailableError =>
    new SqlUnavailableError({ connection: database.name, driver: database.tech, op: 'acquire' });
  return {
    connect: () => {
      if (isEnded) {
        return Promise.reject(unavailable());
      }
      // Inside an open transaction of the connection: its client, borrowed (join-dialect.ts).
      const held = database.activeNative() as PostgresPoolClient | undefined;
      if (held !== undefined) {
        return Promise.resolve(held);
      }
      const { promise, resolve, reject } =
        Promise.withResolvers<Awaited<ReturnType<PostgresPool['connect']>>>();
      pending.add(reject);
      pool.connect().then(
        (client) => {
          if (pending.delete(reject)) {
            resolve(client);
          } else {
            client.release();
          }
        },
        (e: unknown) => {
          if (pending.delete(reject)) {
            reject(e);
          }
        },
      );
      return promise;
    },
    end: () => {
      isEnded = true;
      const error = unavailable();
      for (const reject of pending) {
        reject(error);
      }
      pending.clear();
      return Promise.resolve();
    },
    options: pool.options,
  };
}

/** The code of mysql2 for a statement that ran past its own `timeout`. */
const STATEMENT_TIMEOUT = 'PROTOCOL_SEQUENCE_TIMEOUT';

/** `killQuery` of a MySQL connection (`SqlMysql` and the drivers built on it). */
interface MysqlKiller {
  killQuery(threadId: number, ranMs?: number): Promise<void>;
  /** The deadlock that ended the open transaction on the connection. */
  deadlockOf(connection: object): Error | undefined;
  /** Tells the open transaction on the connection of an error. */
  noteDeadlock(connection: object, error: unknown): void;
}

/** A raw query of mysql2 as `MysqlPoolConnection` calls it, with the options form. */
type MysqlQuery = (
  options: { readonly sql: string; readonly timeout?: number },
  parameters: unknown,
  callback?: (error: unknown, result: MysqlQueryResult) => void,
) => ReturnType<MysqlPoolConnection['query']>;

/**
 * A connection of the mysql2 pool as Kysely gets it, whose statements run within the statement
 * limit of the SQL connection (mysql2's `timeout`). mysql2 only rejects a statement past it: the
 * statement still runs and every later command of the connection would wait behind it, so the
 * connection is destroyed then; its later commands (a rollback) fail at once and its release does
 * nothing, and the statement is stopped on the server (`killQuery`). A stream runs without the limit, which would count the time its reader takes.
 */
class SqlKyselyMysqlConnection implements MysqlPoolConnection {
  private readonly _raw: MysqlPoolConnection;
  private readonly _timeoutMs: number;
  private readonly _killer: Partial<MysqlKiller>;

  /**
   * Takes the connection of the pool, the statement limit (`0`: none) and the SQL connection that
   * stops a timed-out statement on the server.
   */
  constructor(raw: MysqlPoolConnection, timeoutMs: number, killer: Partial<MysqlKiller>) {
    this._raw = raw;
    this._timeoutMs = timeoutMs;
    this._killer = killer;
  }

  get config(): object {
    return this._raw.config;
  }

  get threadId(): number {
    return this._raw.threadId;
  }

  connect(callback?: (error: unknown) => void): void {
    this._raw.connect(callback);
  }

  destroy(): void {
    this._raw.destroy();
  }

  release(): void {
    this._raw.release();
  }

  query(
    sql: string,
    parameters: unknown,
    callback?: (error: unknown, result: MysqlQueryResult) => void,
  ): ReturnType<MysqlPoolConnection['query']> {
    // A deadlock rolled the transaction this Kysely joined back: a later statement would be
    // committed on its own.
    const deadlock = this._killer.deadlockOf?.(this._raw);
    if (callback === undefined) {
      // Kysely streams the command.
      if (deadlock !== undefined) {
        const stream = (): Readable =>
          new Readable({
            read(): void {
              this.destroy(deadlock);
            },
          });
        return { stream };
      }
      const command = this._raw.query(sql, parameters);
      (command as unknown as EventEmitter).once(errorMonitor, (error: unknown) => {
        this._killer.noteDeadlock?.(this._raw, error);
      });
      return command;
    }
    if (deadlock !== undefined) {
      callback(deadlock, undefined as unknown as MysqlQueryResult);
      return undefined as unknown as ReturnType<MysqlPoolConnection['query']>;
    }
    const query = this._raw.query.bind(this._raw) as unknown as MysqlQuery;
    const options = this._timeoutMs > 0 ? { sql, timeout: this._timeoutMs } : { sql };
    return query(options, parameters, (error, result) => {
      this._killer.noteDeadlock?.(this._raw, error);
      if (typeof error === 'object' && error !== null && 'code' in error) {
        if (error.code === STATEMENT_TIMEOUT) {
          const threadId = this._raw.threadId;
          this._raw.destroy();
          if (typeof this._killer.killQuery === 'function') {
            void this._killer.killQuery(threadId, this._timeoutMs);
          }
        }
      }
      callback(error, result);
    });
  }
}

/**
 * The callback pool under a `mysql2/promise` pool, which Kysely may use but never end. A
 * connection is waited for at most the acquire timeout of the SQL connection (mysql2's pool would
 * queue the caller forever), and its statements run within its statement timeout.
 */
function keptMysqlPool(database: SqlBase): MysqlPool {
  const pool = (database.native as { readonly pool: MysqlPool }).pool;
  const limits = database.$leyyo;
  const timeoutMs = limits.statementTimeoutMs();
  // One wrapper per connection of the pool, so Kysely keeps its own per connection.
  const wrapped = new WeakMap<MysqlPoolConnection, SqlKyselyMysqlConnection>();
  const getConnection = promisify(pool.getConnection.bind(pool));
  const boundedOf = (connection: MysqlPoolConnection): SqlKyselyMysqlConnection => {
    let bounded = wrapped.get(connection);
    if (bounded === undefined) {
      bounded = new SqlKyselyMysqlConnection(
        connection,
        timeoutMs,
        database as Partial<MysqlKiller>,
      );
      wrapped.set(connection, bounded);
    }
    return bounded;
  };
  const pending = new Set<() => void>();
  let isEnded = false;
  return {
    getConnection: (callback) => {
      const fail = (error: unknown): void => {
        // Kysely reads only the error then.
        callback(error, undefined as unknown as MysqlPoolConnection);
      };
      const cancel = (): void => {
        pending.delete(cancel);
        fail(
          new SqlUnavailableError({
            connection: database.name,
            driver: database.tech,
            op: 'acquire',
          }),
        );
      };
      if (isEnded) {
        cancel();
        return;
      }
      // Inside an open transaction of the connection: its connection, borrowed (join-dialect.ts).
      const held = database.activeNative() as
        { readonly connection: MysqlPoolConnection } | undefined;
      if (held !== undefined) {
        callback(undefined, boundedOf(held.connection));
        return;
      }
      pending.add(cancel);
      const acquiring = getConnection();
      void limits
        .acquire(acquiring, (connection) => {
          connection.release();
        })
        .then(
          (connection) => {
            if (!pending.delete(cancel)) {
              connection.release();
              return;
            }
            callback(undefined, boundedOf(connection));
          },
          (e: unknown) => {
            if (pending.delete(cancel)) {
              fail(e);
            }
          },
        );
    },
    end: (callback) => {
      isEnded = true;
      for (const cancel of pending) {
        cancel();
      }
      callback(undefined);
    },
  };
}

sqlKyselyTypes.register('postgres', {
  config: 'leyyo.sql.postgres.SqlPostgresConfig',
  packageName: '@leyyo/sql-postgres',
  load: async () => (await import('@leyyo/sql-postgres')).SqlPostgres,
  dialectOf: (database) => new PostgresDialect({ pool: keptPostgresPool(database) }),
  isJoining: true,
});
sqlKyselyTypes.register('mysql', {
  config: 'leyyo.sql.mysql.SqlMysqlConfig',
  packageName: '@leyyo/sql-mysql',
  load: async () => (await import('@leyyo/sql-mysql')).SqlMysql,
  dialectOf: (database) => new MysqlDialect({ pool: keptMysqlPool(database) }),
  isJoining: true,
});
sqlKyselyTypes.register('sqlite', {
  config: 'leyyo.sql.sqlite.SqlSqliteConfig',
  packageName: '@leyyo/sql-sqlite',
  load: async () => (await import('@leyyo/sql-sqlite')).SqlSqlite,
  // Through the connection's queue, never on its database directly (sqlite-lease.ts).
  dialectOf: (database) => new SqliteLeaseDialect(database as SqlSqlite),
  isJoining: true,
});
