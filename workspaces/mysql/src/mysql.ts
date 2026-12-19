import { logger, transportPolicy, type TransportTls } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDeadlockError,
  SqlQueryError,
  SqlQuotaError,
  SqlRaisedError,
  SqlSetup,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_ISOLATION_LEVELS,
  SQL_TIMEOUT_DEFAULTS,
  type SqlErrorClass,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import type { Connection, Pool, PoolConnection, PoolOptions, QueryOptions } from 'mysql2/promise';
import type { Readable } from 'node:stream';
import {
  SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS,
  SqlMysqlConfig,
  type SqlMysqlOptions,
} from './config/mysql.config.ts';

const log = logger.named('leyyo.sql.SqlMysql');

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
  // ER_DUP_KEY, ER_DUP_ENTRY, ER_DUP_ENTRY_WITH_KEY_NAME
  1022: SqlDuplicateError,
  1062: SqlDuplicateError,
  1586: SqlDuplicateError,
  // ER_ROW_IS_REFERENCED(_2), ER_NO_REFERENCED_ROW(_2), ER_BAD_NULL_ERROR,
  // ER_NO_DEFAULT_FOR_FIELD, ER_CHECK_CONSTRAINT_VIOLATED
  1216: SqlIntegrityError,
  1217: SqlIntegrityError,
  1451: SqlIntegrityError,
  1452: SqlIntegrityError,
  1048: SqlIntegrityError,
  1364: SqlIntegrityError,
  3819: SqlIntegrityError,
  // ER_LOCK_DEADLOCK, ER_LOCK_WAIT_TIMEOUT
  1213: SqlDeadlockError,
  1205: SqlDeadlockError,
  // ER_ACCESS_DENIED_ERROR, ER_DBACCESS_DENIED_ERROR, ER_ACCESS_DENIED_NO_PASSWORD_ERROR
  1045: SqlAuthenticationError,
  1044: SqlAuthenticationError,
  1698: SqlAuthenticationError,
  // ER_SIGNAL_EXCEPTION: SIGNAL SQLSTATE '45000'
  1644: SqlRaisedError,
  // ER_QUERY_TIMEOUT: max_execution_time; ER_QUERY_INTERRUPTED: `KILL QUERY`, the statement was
  // stopped, the server is up
  3024: SqlTimeoutError,
  1317: SqlTimeoutError,
  // ER_CON_COUNT_ERROR (max_connections), ER_TOO_MANY_USER_CONNECTIONS (max_user_connections),
  // ER_USER_LIMIT_REACHED (a resource limit of the user): the server is busy, not down
  1040: SqlQuotaError,
  1203: SqlQuotaError,
  1226: SqlQuotaError,
  // ER_SERVER_SHUTDOWN, client codes of a lost or refused connection
  1053: SqlUnavailableError,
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

/** The code of mysql2 for a connection that broke; the socket codes are the base's. */
const CONNECTION_LOST = 'PROTOCOL_CONNECTION_LOST';

/** The code of mysql2 for a statement that ran past its own `timeout`. */
const STATEMENT_TIMEOUT = 'PROTOCOL_SEQUENCE_TIMEOUT';

/** ER_NO_SUCH_THREAD: the statement ended (and its connection with it) before `KILL QUERY`. */
const NO_SUCH_THREAD = 1094;

/** Where MySQL names the constraint in its message. */
const CONSTRAINT_MESSAGES = [
  /for key '(?:[^'.]+\.)?([^']+)'/, // Duplicate entry 'x' for key 't.uq_name'
  /CONSTRAINT `([^`]+)`/, // a foreign key
  /Check constraint '([^']+)'/,
];

/** The table of a taken key, in front of its name since MySQL 8.0.19: `for key 'users.uq_email'`. */
const KEY_TABLE = /for key '([^'.]+)\.[^']+'/;

/** The callback connection under a pool connection of mysql2, whose queries stream rows. */
interface CoreConnection {
  query(options: QueryOptions, values?: unknown[]): { stream(): Readable };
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
  private _acquireTimeoutMs: number = SQL_TIMEOUT_DEFAULTS.acquireMs;
  private _config: PoolOptions | undefined;
  private _killTimeoutMs: number = SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS;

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
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: SqlMysqlOptions): SqlMysqlOptions {
    this._checkTransport(values);
    return values;
  }

  protected override readonly canAbortOpen = true;

  protected async open(options: SqlMysqlOptions, signal?: AbortSignal): Promise<Pool> {
    signal?.throwIfAborted();
    // 5 min by default, a ceiling; `0` turns it off.
    const timeoutMs = this.statementTimeoutOf(options);
    this._timeoutMs = timeoutMs > 0 ? timeoutMs : undefined;
    this._acquireTimeoutMs = this.acquireTimeoutOf(options);
    this._killTimeoutMs = options.killTimeoutMs ?? SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS;
    this._config = this._configOf(options);
    // Loaded on the first open: an application whose connection never opens never loads mysql2.
    const { default: mysql } = await import('mysql2/promise');
    signal?.throwIfAborted();
    const pool = mysql.createPool(this._config);
    let candidate: PoolConnection | undefined;
    const canceled = Promise.withResolvers<never>();
    const discard = (): void => {
      const connection = candidate;
      candidate = undefined;
      if (connection !== undefined) {
        this._discard(connection);
      }
    };
    const onAbort = (): void => {
      canceled.reject(
        new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' }),
      );
      discard();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // A late checkout observes the signal before issuing SELECT and cleans itself up.
      const probe = (async () => {
        candidate = await pool.getConnection();
        signal?.throwIfAborted();
        await candidate.query('SELECT 1');
        signal?.throwIfAborted();
        candidate.release();
        candidate = undefined;
      })().catch((e: unknown) => {
        discard();
        throw e;
      });
      await Promise.race([probe, canceled.promise]);
      signal?.throwIfAborted();
    } catch (e) {
      await pool.end().catch(() => undefined);
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return pool;
  }

  protected async shut(native: Pool): Promise<void> {
    await native.end();
  }

  /**
   * One statement on a connection of the pool, taken within the acquire timeout. A statement that
   * timed out ends its connection (`_query`), which never goes back to the pool.
   */
  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    const connection = await this._connectionOf(native);
    let result: SqlResult<R>;
    try {
      result = await this._query<R>(connection, sql, params);
    } catch (e) {
      if (!this._isTimedOut(e)) {
        // As mysql2's pool.query does; a connection that broke leaves the pool by itself.
        connection.release();
      }
      throw e;
    }
    connection.release();
    return result;
  }

  /**
   * A connection of the pool, waited for at most `pool.acquireTimeoutMs`: mysql2's pool has no
   * timeout of its own and would queue the caller forever.
   * @throws {SqlTimeoutError} when no connection got free in time.
   */
  private _connectionOf(native: Pool): Promise<PoolConnection> {
    return this.acquireWithin(native.getConnection(), this._acquireTimeoutMs, (connection) => {
      connection.release();
    });
  }

  /**
   * mysql2's promise `PoolConnection` that holds the open transaction of this connection, or
   * `undefined` outside one.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). A statement that commits by itself (DDL on MySQL) ends the
   * transaction behind the connection's back; `beginTransaction`, `commit`, `rollback`, `release`
   * and `destroy` of the connection are the transaction's.
   */
  override activeNative(candidate?: object): PoolConnection | undefined {
    return super.activeNative(candidate) as PoolConnection | undefined;
  }

  /**
   * A transaction on one connection of the pool. Its streams read whole: a row stream left
   * half-read would block the connection for the statements after it.
   */
  protected override async begin(
    native: Pool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const connection = await this._connectionOf(native);
    try {
      if (options.isolation !== undefined) {
        await this._query(
          connection,
          `SET TRANSACTION ISOLATION LEVEL ${SQL_ISOLATION_LEVELS[options.isolation]}`,
        );
      }
      await this._query(
        connection,
        options.isReadOnly === undefined
          ? 'START TRANSACTION'
          : `START TRANSACTION ${options.isReadOnly ? 'READ ONLY' : 'READ WRITE'}`,
      );
    } catch (e) {
      this._discard(connection);
      throw e;
    }
    // Set when a statement timed out: `_query` ended the connection, so the server rolls the
    // transaction back by itself, and a ROLLBACK would only queue behind the running statement.
    const state = { isEnded: false };
    const query = async <R>(sql: string, params?: SqlParams): Promise<SqlResult<R>> => {
      try {
        return await this._query<R>(connection, sql, params);
      } catch (e) {
        if (this._isTimedOut(e)) {
          state.isEnded = true;
        }
        throw e;
      }
    };
    return {
      native: connection,
      run: (sql, params) => query(sql, params),
      commit: async () => {
        await query('COMMIT');
        connection.release();
      },
      rollback: async () => {
        if (state.isEnded) {
          return;
        }
        try {
          await query('ROLLBACK');
          connection.release();
        } catch (e) {
          // A connection whose rollback failed is not given to another caller.
          this._discard(connection);
          throw e;
        }
      },
    };
  }

  /**
   * The rows as they come, on a connection of its own; a stream broken off ends that connection,
   * whose unread rows would block it. The statement timeout runs until the statement answers (its
   * columns, or its end), never while the reader takes the rows: mysql2's own `timeout` would
   * count the reader's time too.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: Pool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const connection = await this._connectionOf(native);
    let isRead = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const core = (connection as PoolConnection & { connection: CoreConnection }).connection;
      const rows = core.query({ sql }, params as unknown[] | undefined).stream();
      if (this._timeoutMs !== undefined) {
        timer = setTimeout(() => {
          rows.destroy(
            new SqlTimeoutError({ connection: this.name, driver: this.tech, op: 'stream' }),
          );
          // The connection ends in `finally`; the statement would keep running on the server.
          void this.killQuery(connection.threadId);
        }, this._timeoutMs);
        const answered = (): void => {
          clearTimeout(timer);
        };
        rows.once('fields', answered).once('end', answered).once('error', answered);
      }
      for await (const row of rows) {
        yield row as R;
      }
      isRead = true;
    } finally {
      clearTimeout(timer);
      if (isRead) {
        connection.release();
      } else {
        this._discard(connection);
      }
    }
  }

  private _discard(connection: Connection): void {
    // Let mysql2 detach the checkout and enter its closing state before destroying the socket.
    // Its destroy() alone ends only the write side of the transport.
    const transport = connection as unknown as { connection?: { stream?: { destroy(): void } } };
    connection.destroy();
    transport.connection?.stream?.destroy();
  }

  /**
   * One statement on a connection of the pool, within the statement timeout. mysql2's `timeout`
   * only rejects the call: the statement keeps running on the server and stays the connection's
   * current command, so every later command of the connection (the next caller's statement, a
   * ROLLBACK) would queue behind it with no limit. A connection whose statement timed out is
   * therefore ended here, never given back to the pool, and its statement is stopped on the server
   * (`killQuery`) without the caller waiting for it.
   */
  private async _query<R>(
    native: PoolConnection,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const options: QueryOptions = {
      sql,
      ...(this._timeoutMs === undefined ? {} : { timeout: this._timeoutMs }),
    };
    let result: Awaited<ReturnType<PoolConnection['query']>>[0];
    try {
      [result] = await (params === undefined
        ? native.query(options)
        : native.query(options, params as unknown[]));
    } catch (e) {
      if (this._isTimedOut(e)) {
        const threadId = native.threadId;
        this._discard(native);
        void this.killQuery(threadId);
      }
      throw e;
    }
    if (Array.isArray(result)) {
      return { rows: result as R[], affected: 0 };
    }
    // 0 when the table has no AUTO_INCREMENT column or nothing was inserted.
    return {
      rows: [],
      affected: result.affectedRows,
      ...(result.insertId > 0 ? { insertId: result.insertId } : {}),
    };
  }

  /**
   * Stops the statement that runs on the server thread `threadId` (`KILL QUERY`): mysql2's
   * `timeout` only gives up on a statement, which keeps running on the server and holding its
   * locks after its connection was ended. It runs on a connection of its own, opened for it (the
   * pool may be full, which is often why the statement was slow), within `killTimeoutMs` (5 s by
   * default, `0` for no limit) for the connect and again for the statement, and ends that
   * connection. It never rejects: a failure is logged as a
   * warning; a thread that already ended is no failure. The virtual layers (knex, Kysely) call it
   * for the statements they run on this connection's pool.
   * @param threadId - the server's id of the connection (`threadId` of mysql2).
   */
  async killQuery(threadId: number): Promise<void> {
    if (this._config === undefined || !Number.isSafeInteger(threadId) || threadId <= 0) {
      return;
    }
    let connection: Connection | undefined;
    try {
      const limit = this._killTimeoutMs > 0 ? this._killTimeoutMs : undefined;
      // Loaded already: the connection is open (`_config` is set by `open`).
      const { default: mysql } = await import('mysql2/promise');
      // mysql2 sets no connect timer for a `connectTimeout` of 0.
      connection = await mysql.createConnection({ ...this._config, connectTimeout: limit ?? 0 });
      // A connection of its own has no pool listening to it: a socket that breaks between its
      // commands would emit with nobody listening, and the process would exit. Its command fails
      // by itself.
      connection.on('error', () => undefined);
      await connection.query({
        sql: `KILL QUERY ${String(threadId)}`,
        ...(limit === undefined ? {} : { timeout: limit }),
      });
    } catch (e) {
      if (this.fieldOf(e, 'errno') !== NO_SUCH_THREAD) {
        log.warn('A timed-out statement could not be stopped on the server', e, {
          connection: this.name,
          driver: this.tech,
          threadId,
        });
      }
    } finally {
      if (connection !== undefined) {
        this._discard(connection);
      }
    }
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const errno = this.fieldOf(e, 'errno');
    if (typeof errno === 'number' && ERRNOS[errno] !== undefined) {
      return ERRNOS[errno];
    }
    if (this._isTimedOut(e)) {
      // mysql2's own `timeout` of a statement
      return SqlTimeoutError;
    }
    const code = this.fieldOf(e, 'code');
    if (this.isNetworkCode(code) || code === CONNECTION_LOST) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  /** Whether `e` is mysql2's error of a statement that ran past its `timeout`. */
  private _isTimedOut(e: unknown): boolean {
    return this.fieldOf(e, 'code') === STATEMENT_TIMEOUT;
  }

  protected override constraintOf(e: unknown): string | undefined {
    if (!(e instanceof Error) || !this.isConstraintFailure(e)) {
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

  /**
   * The table of a taken key from the message; MySQL names the key and its table, never its
   * columns, so the fields come from `.uniques(...)` of the setup.
   */
  protected override tableOf(e: unknown): string | undefined {
    return e instanceof Error ? KEY_TABLE.exec(e.message)?.[1] : undefined;
  }

  /**
   * The pool config: `.native(...)` with the options over it. Without them a connection opens
   * within 10 s (`SQL_TIMEOUT_DEFAULTS.connectMs`) and TCP keepalive finds a peer that died while
   * a connection was idle.
   */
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
      log.warn('Options of .native(...) are overridden by the options', {
        connection: this.name,
        driver: this.tech,
        options: overridden,
      });
    }
    const config: PoolOptions = {
      namedPlaceholders: true,
      enableKeepAlive: true,
      connectTimeout: SQL_TIMEOUT_DEFAULTS.connectMs,
      ...own,
      ...leyyo,
    };
    delete config.ssl;
    const { ssl } = this._sslOf(sql);
    return ssl === undefined ? config : { ...config, ssl };
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes with TLS and the certificate verified, unless it has an exception (`insecure`).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(sql: SqlMysqlOptions): void {
    const { ssl } = this._sslOf(sql);
    const tls: TransportTls =
      ssl === undefined
        ? 'none'
        : typeof ssl !== 'string' && ssl.rejectUnauthorized === false
          ? 'unverified'
          : 'verified';
    transportPolicy.check({
      kind: 'mysql',
      name: this.name,
      address: sql.port === undefined ? sql.host : `${sql.host}:${String(sql.port)}`,
      tls,
      hasCredentials: sql.password !== undefined,
      insecure: sql.insecure,
      setting:
        'SQL_MYSQL_SSL, the ssl of .native(...) (a private CA: ssl: { ca }), or SQL_MYSQL_INSECURE_REASON',
    });
  }

  /**
   * The `ssl` of mysql2: none with `ssl: false`; with `ssl: true` the one of `.native(...)`, else
   * verified TLS (`{}`); when `ssl` is missing, the one of `.native(...)`, else verified TLS off
   * loopback and none on loopback.
   */
  private _sslOf(sql: SqlMysqlOptions): Pick<PoolOptions, 'ssl'> {
    const own = this._library.ssl;
    if (sql.ssl === false) {
      return {};
    }
    if (sql.ssl === true || !transportPolicy.isLoopback(sql.host)) {
      return { ssl: own ?? {} };
    }
    return own === undefined ? {} : { ssl: own };
  }
}
