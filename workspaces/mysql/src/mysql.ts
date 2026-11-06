import { logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabase,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlParams,
  type SqlResult,
  type SqlServerOptions,
  type SqlSetupOptions,
} from '@leyyo/sql';
import mysql from 'mysql2/promise';
import type { Pool, PoolOptions, QueryOptions } from 'mysql2/promise';

/** Options a MySQL setup collects, by setup method. */
export interface MysqlSetupOptions extends SqlSetupOptions<SqlServerOptions> {
  readonly mysql?: PoolOptions;
}

/** The setup of `MysqlDatabase`: `.sql(...)`, `.mysql(...)`, `.attach()`. */
export class MysqlSetup extends SqlSetup<MysqlDatabase, SqlServerOptions, MysqlSetupOptions> {
  /**
   * The pool options of mysql2 (`ssl` details, `charset`, `timezone`, ...). Where `.sql(...)`
   * sets the same thing, `.sql(...)` wins and a warning is logged at attach.
   */
  mysql(options: PoolOptions): this {
    return this.set('mysql', options);
  }
}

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

/**
 * A MySQL (or MariaDB) database through a mysql2 pool:
 * `MysqlDatabase.create('main').sql({ host, database, user, password }).attach()`. Parameters are
 * `?` (an array) or `:name` (an object).
 */
export class MysqlDatabase extends SqlDatabase<Pool> {
  private readonly _config: PoolOptions;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a MySQL database. */
  static create(name?: string): MysqlSetup {
    return new MysqlSetup(name, (o, n) => new MysqlDatabase(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<MysqlSetupOptions>) {
    super('mysql', name);
    this._config = this._configOf(options);
    this._timeoutMs = options.sql?.statementTimeoutMs;
  }

  protected async open(): Promise<Pool> {
    const pool = mysql.createPool(this._config);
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

  /** The pool config: `.mysql(...)` with the options of `.sql(...)` over it. */
  private _configOf(options: Readonly<MysqlSetupOptions>): PoolOptions {
    const own = options.mysql ?? {};
    // attach() checks that .sql(...) was called.
    const sql = options.sql ?? { host: '', database: '', user: '', password: '' };
    const leyyo: PoolOptions = {
      host: sql.host,
      database: sql.database,
      user: sql.user,
      password: sql.password,
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.pool?.min === undefined ? {} : { maxIdle: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { connectionLimit: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined ? {} : { idleTimeout: sql.pool.idleTimeoutMs }),
      ...(sql.connectTimeoutMs === undefined ? {} : { connectTimeout: sql.connectTimeoutMs }),
    };
    const overridden = Object.keys(leyyo).filter((k) => own[k as keyof PoolOptions] !== undefined);
    if (overridden.length > 0) {
      logger.named(this).warn('Options of .mysql(...) are overridden by .sql(...)', {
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
