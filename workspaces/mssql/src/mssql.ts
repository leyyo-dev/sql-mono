import { logger, transportPolicy, type TransportTls } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  type SqlErrorClass,
  type SqlIsolation,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import type mssqlLibrary from 'mssql';
import type {
  config as MssqlConfig,
  Connection,
  ConnectionPool,
  Request,
  Transaction,
} from 'mssql';
import {
  SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS,
  SqlMssqlConfig,
  type SqlMssqlOptions,
} from './config/mssql.config.ts';

const log = logger.named('leyyo.sql.SqlMssql');

/** The mssql library, loaded when a connection opens. */
type MssqlLibrary = typeof mssqlLibrary;

/** The names of the isolation levels in `ISOLATION_LEVEL` of mssql. */
const ISOLATION: Readonly<Record<SqlIsolation, keyof MssqlLibrary['ISOLATION_LEVEL']>> = {
  'read-uncommitted': 'READ_UNCOMMITTED',
  'read-committed': 'READ_COMMITTED',
  'repeatable-read': 'REPEATABLE_READ',
  serializable: 'SERIALIZABLE',
};

/** The rows a stream keeps before it pauses its request. */
const STREAM_BUFFER = 500;

/** The connections of the pool when the options give no `pool.max`, mssql's own. */
const DEFAULT_POOL_MAX = 10;

/**
 * The setup of `SqlMssql`: `.configure(...)`, `.native(...)` with the config of mssql
 * (`options.instanceName`, `options.trustServerCertificate`, `authentication`, ...), `.attach()`.
 */
export class SqlMssqlSetup extends SqlSetup<
  SqlMssql,
  SqlMssqlOptions,
  SqlMssqlOptions,
  Partial<MssqlConfig>
> {}

/** Error numbers of SQL Server. */
const NUMBERS: Readonly<Record<number, SqlErrorClass>> = {
  // unique constraint, unique index
  2627: SqlDuplicateError,
  2601: SqlDuplicateError,
  // foreign key or check, null into a NOT NULL column
  547: SqlIntegrityError,
  515: SqlIntegrityError,
  // deadlock victim, snapshot update conflict
  1205: SqlDeadlockError,
  3960: SqlDeadlockError,
  // login failed, the database of the login cannot be opened
  18456: SqlAuthenticationError,
  18452: SqlAuthenticationError,
  18486: SqlAuthenticationError,
  18487: SqlAuthenticationError,
  4060: SqlAuthenticationError,
  // lock request timeout
  1222: SqlTimeoutError,
  // the server is shutting down or paused
  6005: SqlUnavailableError,
  17142: SqlUnavailableError,
  // syntax, unknown column, object or procedure, conversion, truncation, overflow, undeclared
  // variable
  102: SqlQueryError,
  156: SqlQueryError,
  207: SqlQueryError,
  208: SqlQueryError,
  2812: SqlQueryError,
  137: SqlQueryError,
  241: SqlQueryError,
  245: SqlQueryError,
  8114: SqlQueryError,
  8115: SqlQueryError,
  8152: SqlQueryError,
  2628: SqlQueryError,
  8134: SqlQueryError,
};

/** User errors start here: `THROW 50001, ...`, `RAISERROR('...', 16, 1)` (50000). */
const FIRST_USER_NUMBER = 50000;

/** Codes of mssql for a connection that could not be made, broke or timed out. */
const UNAVAILABLE_CODES = new Set([
  'ETIMEOUT',
  'ESOCKET',
  'ECONNCLOSED',
  'EINSTLOOKUP',
  'ENOTOPEN',
  'ENOCONN',
]);

/** The longest wait tarn's timers take; `0` (wait as long as it takes) becomes it. */
const LONGEST_WAIT_MS = 2_147_483_647;

/** The parts of a tedious connection the driver closes when a transaction cannot end. */
interface TediousConnection {
  close(): void;
}

/** The part of mssql's transaction that holds its connection (private to mssql). */
interface HeldTransaction {
  readonly _acquiredConnection: TediousConnection | null;
}

/** The part of mssql's pool that takes a connection back (used by its own transactions). */
interface ReleasingPool {
  release(connection: TediousConnection): unknown;
}

/** The table of a taken key: `Cannot insert duplicate key in object 'dbo.users'`. */
const KEY_OBJECT = /duplicate key (?:row )?in object '([^']+)'/i;

/** Where SQL Server names the constraint in its message. */
const CONSTRAINT_MESSAGES = [/constraint ['"]([^'"]+)['"]/i, /unique index '([^']+)'/i];

/**
 * A Microsoft SQL Server (or Azure SQL) database through an mssql connection pool:
 * `SqlMssql.create().configure(SQL_MSSQL_CONFIG).attach()` reads `SQL_MSSQL_*`,
 * `.configure({ host, database, user, password })` takes the options. Parameters are named,
 * `@name` (an object); an array binds `@p0`, `@p1`, ...
 */
export class SqlMssql extends SqlBase<ConnectionPool, SqlMssqlOptions> {
  private readonly _library: Partial<MssqlConfig>;
  private _cancelTimeoutMs: number = SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS;
  private _libraryLoad: Promise<MssqlLibrary> | undefined;
  private readonly _streamShutdown = new WeakMap<ConnectionPool, Set<() => void>>();

  /** The setup of an MSSQL database. */
  static create(name?: string): SqlMssqlSetup {
    return new SqlMssqlSetup(
      name,
      (settings, n, library) => new SqlMssql(n, settings, library),
      SqlMssqlConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlMssqlOptions, SqlMssqlOptions>,
    library: Partial<MssqlConfig> | undefined,
  ) {
    super('mssql', name, settings, library);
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
  protected override toOptions(values: SqlMssqlOptions): SqlMssqlOptions {
    this._checkTransport(values);
    return values;
  }

  protected override readonly canAbortOpen = true;

  protected async open(options: SqlMssqlOptions, signal?: AbortSignal): Promise<ConnectionPool> {
    signal?.throwIfAborted();
    const given = this._configOf(options);
    this._cancelTimeoutMs = given.options?.cancelTimeout ?? SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS;
    // Loaded on the first open: an application whose connection never opens never loads mssql.
    const mssql = await this._loaded();
    signal?.throwIfAborted();
    const pending = new Set<Connection>();
    let isOpening = true;
    const abort = (): void => {
      for (const connection of pending) {
        try {
          connection.close();
        } catch (e) {
          log.warn('An opening MSSQL connection could not be canceled', e, {
            connection: this.name,
            driver: this.tech,
          });
        }
      }
      pending.clear();
    };
    const pool = new mssql.ConnectionPool({
      ...given,
      beforeConnect: (connection) => {
        if (isOpening) {
          pending.add(connection);
          connection.once('end', () => {
            pending.delete(connection);
          });
          if (signal?.aborted) {
            abort();
          }
        }
        given.beforeConnect?.(connection);
      },
    });
    // A connection of the pool that breaks emits on the pool; without a listener the process
    // would exit.
    pool.on('error', (e: unknown) => {
      log.warn('An MSSQL connection failed', this.mapError(e, 'idle'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await pool.connect();
      signal?.throwIfAborted();
    } catch (e) {
      abort();
      await pool.close().catch(() => undefined);
      if (signal?.aborted) {
        throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' });
      }
      throw e;
    } finally {
      isOpening = false;
      pending.clear();
      signal?.removeEventListener('abort', abort);
    }
    this._streamShutdown.set(pool, new Set());
    return pool;
  }

  protected async shut(native: ConnectionPool): Promise<void> {
    const streams = this._streamShutdown.get(native);
    this._streamShutdown.delete(native);
    for (const stop of streams ?? []) {
      stop();
    }
    await native.close();
  }

  protected async run<R>(
    native: ConnectionPool,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    return this._query<R>(native.request(), sql, params);
  }

  /**
   * mssql's `Transaction` of the open transaction of this connection, or `undefined` outside one:
   * a statement runs in it through a request made on it, `new mssql.Request(db.activeNative())`
   * (`mssql` from `@leyyo/sql-mssql/sdk`); its connection is not reachable apart from it.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). Never call its `begin`, `commit` or `rollback`, and await every
   * request before the work ends: mssql refuses a commit while a request of the transaction runs.
   */
  override activeNative(candidate?: object): Transaction | undefined {
    return super.activeNative(candidate) as Transaction | undefined;
  }

  protected override poolMaxOf(): number {
    return this.$leyyo.options().pool?.max ?? this._library.pool?.max ?? DEFAULT_POOL_MAX;
  }

  /**
   * A transaction of mssql on one connection of the pool; SQL Server has no read-only transaction.
   * Its streams read whole: one connection runs one request at a time.
   * @throws {DeveloperError} `leyyo.sql.unsupported-transaction` for `isReadOnly`.
   */
  protected override async begin(
    native: ConnectionPool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    if (options.isReadOnly === true) {
      throw this.unsupported(
        'read-only transaction',
        'Leave isReadOnly out on SQL Server; read through a login or a database that may only read, or a snapshot isolation level.',
      );
    }
    const mssql = await this._loaded();
    const tx = new mssql.Transaction(native);
    await (options.isolation === undefined
      ? tx.begin()
      : tx.begin(mssql.ISOLATION_LEVEL[ISOLATION[options.isolation]]));
    // The statements of the transaction that run; a rollback cancels them.
    const running = new Map<Request, Promise<unknown>>();
    return {
      native: tx,
      run: async <R>(sql: string, params?: SqlParams): Promise<SqlResult<R>> => {
        const request = new mssql.Request(tx);
        const answer = this._query<R>(request, sql, params);
        running.set(request, answer);
        try {
          return await answer;
        } finally {
          running.delete(request);
        }
      },
      commit: () => tx.commit(),
      rollback: () => this._rollback(native, tx, running),
    };
  }

  /**
   * Rolls a transaction back and gives its connection back to the pool, never leaving it checked
   * out. mssql refuses a rollback (and a commit) while a statement of the transaction runs
   * (`EREQINPROG`: the work failed while another statement ran, `Promise.all` of two), and only a
   * rollback or a commit that runs gives the connection back, so it would stay checked out with
   * its locks held. The running statements are cancelled and waited for (at most `cancelTimeoutMs`,
   * 5 s by default), then the
   * rollback runs again; when it still fails, the connection is closed and given back, and the
   * pool replaces it. A transaction the server ended itself has given its connection back already.
   */
  private async _rollback(
    native: ConnectionPool,
    tx: InstanceType<MssqlLibrary['Transaction']>,
    running: ReadonlyMap<Request, Promise<unknown>>,
  ): Promise<void> {
    try {
      await tx.rollback();
      return;
    } catch (e) {
      if (this.fieldOf(e, 'code') !== 'EREQINPROG') {
        this._discard(native, tx);
        throw e;
      }
    }
    for (const request of running.keys()) {
      request.cancel();
    }
    let timer: NodeJS.Timeout | undefined;
    const waitMs = this._cancelTimeoutMs;
    await Promise.race([
      Promise.allSettled(running.values()),
      ...(waitMs > 0
        ? [
            new Promise((resolve) => {
              timer = setTimeout(resolve, waitMs);
            }),
          ]
        : []),
    ]);
    clearTimeout(timer);
    try {
      await tx.rollback();
    } catch (e) {
      this._discard(native, tx);
      throw e;
    }
  }

  /**
   * Closes the connection a transaction still holds and gives it back to the pool, which drops a
   * closed connection (`validate` of mssql) and opens another; the server rolls the transaction
   * back when its session ends.
   */
  /** The mssql library, loaded once, on the first open. */
  private _loaded(): Promise<MssqlLibrary> {
    this._libraryLoad ??= import('mssql').then((m) => m.default);
    return this._libraryLoad;
  }

  private _discard(native: ConnectionPool, tx: InstanceType<MssqlLibrary['Transaction']>): void {
    const connection = (tx as unknown as HeldTransaction)._acquiredConnection;
    if (connection === null) {
      return;
    }
    try {
      connection.close();
    } finally {
      (native as unknown as ReleasingPool).release(connection);
    }
  }

  /**
   * The rows as they come (`stream` of a request of mssql), paused while the reader is behind; a
   * stream broken off cancels its request.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: ConnectionPool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const unavailable = (): SqlUnavailableError =>
      new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'stream' });
    const streams = this._streamShutdown.get(native);
    if (streams === undefined) {
      throw unavailable();
    }
    const request = native.request();
    request.stream = true;
    const rows: R[] = [];
    let isCanceled = false;
    // Written by the events of the request, read by the loop.
    const state: { failure?: unknown; isDone: boolean; wake: (() => void) | undefined } = {
      isDone: false,
      wake: undefined,
    };
    const signal = (): void => {
      state.wake?.();
      state.wake = undefined;
    };
    const cancel = (): void => {
      if (state.isDone || isCanceled) {
        return;
      }
      isCanceled = true;
      rows.length = 0;
      state.failure ??= unavailable();
      signal();
      try {
        request.cancel();
      } catch (e) {
        log.warn('An MSSQL stream request could not be canceled', e, {
          connection: this.name,
          driver: this.tech,
        });
      }
    };
    request.on('row', (row: R) => {
      if (isCanceled) {
        return;
      }
      rows.push(row);
      if (rows.length >= STREAM_BUFFER) {
        request.pause();
      }
      signal();
    });
    request.on('error', (e: unknown) => {
      state.failure ??= e;
      signal();
    });
    request.on('done', () => {
      state.isDone = true;
      signal();
    });
    streams.add(cancel);
    void this._query(request, sql, params)
      .catch((e: unknown) => {
        state.failure ??= e;
        signal();
      })
      .finally(() => {
        streams.delete(cancel);
      });
    try {
      for (;;) {
        const row = rows.shift();
        if (row !== undefined) {
          if (rows.length < STREAM_BUFFER / 2) {
            request.resume();
          }
          yield row;
          continue;
        }
        if (state.failure !== undefined) {
          throw this.mapError(state.failure, 'stream');
        }
        if (state.isDone) {
          return;
        }
        await new Promise<void>((resolve) => {
          state.wake = resolve;
        });
      }
    } finally {
      streams.delete(cancel);
      cancel();
    }
  }

  /** One statement on a request of the pool or of a transaction. */
  private async _query<R>(
    request: Request,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const entries = Array.isArray(params)
      ? (params as readonly unknown[]).map((v, index): [string, unknown] => [
          `p${String(index)}`,
          v,
        ])
      : Object.entries(params ?? {});
    for (const [key, value] of entries) {
      request.input(key, value);
    }
    const result = await request.query(sql);
    // A statement that returns rows has a record set; the others only count the affected rows.
    // A request in stream mode gives its rows as events and resolves without record sets (null).
    const recordsets = result.recordsets as unknown as R[][] | null | undefined;
    const [rows] = recordsets ?? [];
    if (rows !== undefined) {
      return { rows, affected: 0 };
    }
    return {
      rows: [],
      affected: ((result.rowsAffected as number[] | null | undefined) ?? []).reduce(
        (a, b) => a + b,
        0,
      ),
    };
  }

  /** SQL Server's savepoints: `SAVE TRANSACTION`, rolled back by name, released with the transaction. */
  protected override savepointSql(name: string): {
    readonly save: string;
    readonly release?: string;
    readonly rollback: string;
  } {
    return { save: `SAVE TRANSACTION ${name}`, rollback: `ROLLBACK TRANSACTION ${name}` };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const num = this.fieldOf(e, 'number');
    if (typeof num === 'number') {
      return num >= FIRST_USER_NUMBER ? SqlRaisedError : NUMBERS[num];
    }
    if (
      e instanceof Error &&
      e.message.startsWith('Failed to acquire a connection from the pool')
    ) {
      // tarn's acquireTimeoutMillis (its TimeoutError has no name of its own): the pool is busy,
      // not the server down
      return SqlTimeoutError;
    }
    const code = this.fieldOf(e, 'code');
    if (code === 'ELOGIN') {
      return SqlAuthenticationError;
    }
    if (code === 'ETIMEOUT' && this.fieldOf(e, 'name') === 'RequestError') {
      // the requestTimeout of a statement; a ConnectionError with ETIMEOUT could not connect
      return SqlTimeoutError;
    }
    if (this.isNetworkCode(code) || (typeof code === 'string' && UNAVAILABLE_CODES.has(code))) {
      return SqlUnavailableError;
    }
    return undefined;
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
   * The table of a taken key from the message, without its schema; SQL Server names the
   * constraint or index and its table, never its columns, so the fields come from `.uniques(...)`
   * of the setup.
   */
  protected override tableOf(e: unknown): string | undefined {
    const object = e instanceof Error ? KEY_OBJECT.exec(e.message)?.[1] : undefined;
    return object === undefined ? undefined : this.nameOf(object);
  }

  /**
   * The config: `.native(...)` with the options over it. Without them a connection opens within
   * 10 s, a statement runs at most 5 min (mssql's own default is 15 s, which cuts normal work
   * short) and a caller waits at most 10 s for a free connection (`SQL_TIMEOUT_DEFAULTS`); tarn and
   * tedious cannot wait forever, so `0` of those two waits as long as a timer can (about 24 days). tedious keeps TCP
   * keepalive on by itself. A statement past its `requestTimeout` is cancelled on the server
   * (tedious sends an attention), whose acknowledgement is waited for at most `cancelTimeoutMs`
   * (tedious's `cancelTimeout`, 5 s; `0` waits as long as it takes) before the connection is closed.
   */
  private _configOf(sql: SqlMssqlOptions): MssqlConfig {
    const own = this._library;
    const acquireMs = sql.pool?.acquireTimeoutMs;
    const leyyo: Partial<MssqlConfig> = {
      server: sql.host,
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.connectTimeoutMs === undefined
        ? {}
        : { connectionTimeout: sql.connectTimeoutMs > 0 ? sql.connectTimeoutMs : LONGEST_WAIT_MS }),
      ...(sql.statementTimeoutMs === undefined ? {} : { requestTimeout: sql.statementTimeoutMs }),
    };
    const pool = {
      ...(sql.pool?.min === undefined ? {} : { min: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { max: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMillis: sql.pool.idleTimeoutMs }),
      ...(acquireMs === undefined
        ? {}
        : { acquireTimeoutMillis: acquireMs > 0 ? acquireMs : LONGEST_WAIT_MS }),
    };
    const overridden = [
      ...Object.keys(leyyo).filter((k) => own[k as keyof MssqlConfig] !== undefined),
      ...Object.keys(pool)
        .filter((k) => own.pool?.[k as keyof typeof pool] !== undefined)
        .map((k) => `pool.${k}`),
      ...(sql.ssl !== undefined && own.options?.encrypt !== undefined ? ['options.encrypt'] : []),
      ...(sql.cancelTimeoutMs !== undefined && own.options?.cancelTimeout !== undefined
        ? ['options.cancelTimeout']
        : []),
    ];
    if (overridden.length > 0) {
      log.warn('Options of .native(...) are overridden by the options', {
        connection: this.name,
        driver: this.tech,
        options: overridden,
      });
    }
    return {
      connectionTimeout: SQL_TIMEOUT_DEFAULTS.connectMs,
      requestTimeout: SQL_TIMEOUT_DEFAULTS.statementMs,
      ...own,
      ...leyyo,
      server: sql.host,
      pool: { acquireTimeoutMillis: SQL_TIMEOUT_DEFAULTS.acquireMs, ...own.pool, ...pool },
      options: {
        cancelTimeout: SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS,
        ...own.options,
        ...this._encryptOf(sql),
        ...(sql.cancelTimeoutMs === undefined ? {} : { cancelTimeout: sql.cancelTimeoutMs }),
      },
    };
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes encrypted with the certificate verified, unless it has an exception (`insecure`).
   * `trustServerCertificate: true` (of `.native(...)`) takes any certificate: `unverified`.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(sql: SqlMssqlOptions): void {
    const own = this._library;
    // mssql encrypts and verifies when nothing says otherwise.
    const isEncrypted = (this._encryptOf(sql).encrypt ?? own.options?.encrypt ?? true) !== false;
    const isTrusted = own.options?.trustServerCertificate === true;
    const tls: TransportTls = !isEncrypted ? 'none' : isTrusted ? 'unverified' : 'verified';
    transportPolicy.check({
      kind: 'mssql',
      name: this.name,
      address: sql.port === undefined ? sql.host : `${sql.host}:${String(sql.port)}`,
      tls,
      hasCredentials: sql.password !== undefined || own.authentication !== undefined,
      insecure: sql.insecure,
      setting:
        'SQL_MSSQL_SSL, options of .native(...) (never trustServerCertificate: true), or SQL_MSSQL_INSECURE_REASON',
    });
  }

  /**
   * tedious's `encrypt` over the one of `.native(...)`: the one of `ssl`; when missing, on off
   * loopback unless `.native(...)` sets it, and nothing on loopback (mssql's default).
   */
  private _encryptOf(sql: SqlMssqlOptions): { encrypt?: boolean } {
    if (sql.ssl !== undefined) {
      return { encrypt: sql.ssl };
    }
    return transportPolicy.isLoopback(sql.host) || this._library.options?.encrypt !== undefined
      ? {}
      : { encrypt: true };
  }
}
