import { logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlConstraintError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlIsolation,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, PoolOptions, QueryOptions } from 'mysql2/promise';
import { SqlMysqlConfig, type SqlMysqlOptions } from './config/mysql.config.ts';

/**
 * The setup of `SqlMysql`: `.configure(...)`, `.native(...)` with mysql2's pool options (`ssl`
 * details, `charset`, `timezone`, ...), `.attach()`.
 */
export class SqlMysqlSetup extends SqlSetup<
  SqlMysql,
  SqlMysqlOptions,
  SqlMysqlOptions,
  PoolOptions
> {}

/** Error numbers of the server (`errno`). */
const ERRNOS: Readonly<Record<number, SqlErrorClass>> = {
  // ER_DUP_ENTRY, ER_ROW_IS_REFERENCED(_2), ER_NO_REFERENCED_ROW(_2), ER_BAD_NULL_ERROR,
  // ER_NO_DEFAULT_FOR_FIELD, ER_CHECK_CONSTRAINT_VIOLATED
  1062: SqlConstraintError,
  1216: SqlConstraintError,
  1217: SqlConstraintError,
  1451: SqlConstraintError,
  1452: SqlConstraintError,
  1048: SqlConstraintError,
  1364: SqlConstraintError,
  3819: SqlConstraintError,
  // ER_LOCK_DEADLOCK, ER_LOCK_WAIT_TIMEOUT
  1213: SqlDeadlockError,
  1205: SqlDeadlockError,
  // ER_ACCESS_DENIED_ERROR, ER_DBACCESS_DENIED_ERROR, ER_ACCESS_DENIED_NO_PASSWORD_ERROR
  1045: SqlAuthenticationError,
  1044: SqlAuthenticationError,
  1698: SqlAuthenticationError,
  // ER_SIGNAL_EXCEPTION: SIGNAL SQLSTATE '45000'
  1644: SqlRaisedError,
  // ER_CON_COUNT_ERROR, ER_SERVER_SHUTDOWN, ER_QUERY_INTERRUPTED, ER_QUERY_TIMEOUT, client codes
  // of a lost or refused connection
  1040: SqlUnavailableError,
  1053: SqlUnavailableError,
  1317: SqlUnavailableError,
  3024: SqlUnavailableError,
  2002: SqlUnavailableError,
  2003: SqlUnavailableError,
  2006: SqlUnavailableError,
  2013: SqlUnavailableError,
  // ER_PARSE_ERROR, ER_NO_SUCH_TABLE, ER_BAD_FIELD_ERROR, ER_BAD_DB_ERROR, ER_TRUNCATED_WRONG_VALUE,
  // ER_TRUNCATED_WRONG_VALUE_FOR_FIELD, ER_DATA_TOO_LONG, ER_WARN_DATA_OUT_OF_RANGE,
  // ER_DIVISION_BY_ZERO, ER_WRONG_VALUE_COUNT_ON_ROW, ER_NON_UNIQ_ERROR, ER_SP_DOES_NOT_EXIST
  1064: SqlQueryError,
  1146: SqlQueryError,
  1054: SqlQueryError,
  1049: SqlQueryError,
  1292: SqlQueryError,
  1366: SqlQueryError,
  1406: SqlQueryError,
  1264: SqlQueryError,
  1365: SqlQueryError,
  1136: SqlQueryError,
  1052: SqlQueryError,
  1305: SqlQueryError,
};

/** Error codes of Node.js sockets and of mysql2 for a connection that broke. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
]);

/** Where MySQL names the constraint in its message. */
const CONSTRAINT_MESSAGES = [
  /for key '(?:[^'.]+\.)?([^']+)'/, // Duplicate entry 'x' for key 't.uq_name'
  /CONSTRAINT `([^`]+)`/, // a foreign key
  /Check constraint '([^']+)'/,
];

/** The isolation levels as MySQL writes them. */
const ISOLATION: Readonly<Record<SqlIsolation, string>> = {
  'read-uncommitted': 'READ UNCOMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
};

/** The callback connection under a pool connection of mysql2, whose queries stream rows. */
interface CoreConnection {
  query(options: QueryOptions, values?: unknown[]): { stream(): AsyncIterable<unknown> };
}

/**
 * A MySQL (or MariaDB) database through a mysql2 pool:
 * `SqlMysql.create().configure(SQL_MYSQL_CONFIG).attach()` reads `SQL_MYSQL_*`,
 * `.configure({ host, database, user, password })` takes the options. Parameters are `?` (an
 * array) or `:name` (an object).
 */
export class SqlMysql extends SqlBase<Pool, SqlMysqlOptions> {
  private readonly _library: PoolOptions;
  private _timeoutMs: number | undefined;

  /** The setup of a MySQL database. */
  static create(name?: string): SqlMysqlSetup {
    return new SqlMysqlSetup(
      name,
      (settings, n, library) => new SqlMysql(n, settings, library),
      SqlMysqlConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlMysqlOptions, SqlMysqlOptions>,
    library: PoolOptions | undefined,
  ) {
    super('mysql', name, settings, library);
    this._library = library ?? {};
  }

  protected async open(options: SqlMysqlOptions): Promise<Pool> {
    this._timeoutMs = options.statementTimeoutMs;
    const pool = mysql.createPool(this._configOf(options));
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end().catch(() => undefined);
      throw e;
    }
    return pool;
  }

  protected async shut(native: Pool): Promise<void> {
    await native.end();
  }

  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    return this._query<R>(native, sql, params);
  }

  /**
   * A transaction on one connection of the pool. Its streams read whole: a row stream left
   * half-read would block the connection for the statements after it.
   */
  protected override async begin(
    native: Pool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const connection = await native.getConnection();
    try {
      if (options.isolation !== undefined) {
        await connection.query(`SET TRANSACTION ISOLATION LEVEL ${ISOLATION[options.isolation]}`);
      }
      await connection.query(
        options.isReadOnly === undefined
          ? 'START TRANSACTION'
          : `START TRANSACTION ${options.isReadOnly ? 'READ ONLY' : 'READ WRITE'}`,
      );
    } catch (e) {
      connection.destroy();
      throw e;
    }
    return {
      run: (sql, params) => this._query(connection, sql, params),
      commit: async () => {
        await connection.commit();
        connection.release();
      },
      rollback: async () => {
        try {
          await connection.rollback();
          connection.release();
        } catch (e) {
          // A connection whose rollback failed is not given to another caller.
          connection.destroy();
          throw e;
        }
      },
    };
  }

  /**
   * The rows as they come, on a connection of its own; a stream broken off ends that connection,
   * whose unread rows would block it.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: Pool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const connection = await native.getConnection();
    let isRead = false;
    try {
      const core = (connection as PoolConnection & { connection: CoreConnection }).connection;
      const rows = core.query(this._statementOf(sql), params as unknown[] | undefined).stream();
      for await (const row of rows) {
        yield row as R;
      }
      isRead = true;
    } finally {
      if (isRead) {
        connection.release();
      } else {
        connection.destroy();
      }
    }
  }

  /** The options of a statement: its text and the statement timeout. */
  private _statementOf(sql: string): QueryOptions {
    return { sql, ...(this._timeoutMs === undefined ? {} : { timeout: this._timeoutMs }) };
  }

  /** One statement on the pool or on a connection of it. */
  private async _query<R>(
    native: Pool | PoolConnection,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const options: QueryOptions = {
      sql,
      ...(this._timeoutMs === undefined ? {} : { timeout: this._timeoutMs }),
    };
    const [result] = await (params === undefined
      ? native.query(options)
      : native.query(options, params as unknown[]));
    if (Array.isArray(result)) {
      return { rows: result as R[], affected: 0 };
    }
    return { rows: [], affected: result.affectedRows };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const errno = this._fieldOf(e, 'errno');
    if (typeof errno === 'number' && ERRNOS[errno] !== undefined) {
      return ERRNOS[errno];
    }
    const code = this._fieldOf(e, 'code');
    if (typeof code === 'string' && NETWORK_CODES.has(code)) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  protected override constraintOf(e: unknown): string | undefined {
    if (!(e instanceof Error) || this.errorClassOf(e) !== SqlConstraintError) {
      return undefined;
    }
    for (const pattern of CONSTRAINT_MESSAGES) {
      const found = pattern.exec(e.message);
      if (found !== null) {
        return found[1];
      }
    }
    return undefined;
  }

  /** The pool config: `.native(...)` with the options over it. */
  private _configOf(sql: SqlMysqlOptions): PoolOptions {
    const own = this._library;
    const leyyo: PoolOptions = {
      host: sql.host,
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.pool?.min === undefined ? {} : { maxIdle: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { connectionLimit: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined ? {} : { idleTimeout: sql.pool.idleTimeoutMs }),
      ...(sql.connectTimeoutMs === undefined ? {} : { connectTimeout: sql.connectTimeoutMs }),
    };
    const overridden = Object.keys(leyyo).filter((k) => own[k as keyof PoolOptions] !== undefined);
    if (overridden.length > 0) {
      logger.named(this).warn('Options of .native(...) are overridden by the options', {
        database: this.name,
        options: overridden,
      });
    }
    const config: PoolOptions = { namedPlaceholders: true, ...own, ...leyyo };
    if (sql.ssl === true) {
      return { ...config, ssl: own.ssl ?? {} };
    }
    if (sql.ssl === false) {
      delete config.ssl;
    }
    return config;
  }

  /** A field of a mysql2 error. */
  private _fieldOf(e: unknown, field: 'errno' | 'code'): unknown {
    return typeof e === 'object' && e !== null && field in e
      ? (e as Record<string, unknown>)[field]
      : undefined;
  }
}
