import { finished } from 'node:stream/promises';
import { DeveloperError, logger, transportPolicy, type TransportTls } from '@leyyo/core';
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
  SQL_MAX_TIMER_MS,
  SQL_TIMEOUT_DEFAULTS,
  type SqlErrorClass,
  type SqlIsolation,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import type { BindParameters, Connection, InitialiseOptions, Pool, PoolAttributes } from 'oracledb';
import { SqlOracleConfig, type SqlOracleOptions } from './config/oracle.config.ts';
import { type Oracledb, oracleLibrary } from './oracle-library.ts';

const log = logger.named('leyyo.sql.SqlOracle');

/**
 * How long a broken-off stream waits for its result set to close before it drops the connection.
 * A healthy server answers in milliseconds; a peer silent this long has stalled, and a fresh
 * connection is cheaper than holding the reader's `return()` and the checkout.
 */
const STREAM_END_MS = 1_000;

/** The isolation levels as Oracle runs them: the next stronger one it has. */
const ISOLATION: Readonly<Record<SqlIsolation, string>> = {
  'read-uncommitted': 'READ COMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'SERIALIZABLE',
  serializable: 'SERIALIZABLE',
};

/** What `.native(...)` takes: the pool attributes and the client options of oracledb. */
export interface SqlOracleNative {
  /**
   * The pool attributes of oracledb (`poolIncrement`, `stmtCacheSize`, ...). Where the options
   * set the same thing, the options win and a warning is logged.
   */
  readonly pool?: PoolAttributes;
  /** The options of `initOracleClient` (`configDir`, ...) for thick mode, with `libDir`. */
  readonly client?: InitialiseOptions;
}

/**
 * The setup of `SqlOracle`: `.configure(...)`, `.native({ pool, client })`, `.attach()`. Without
 * `libDir` oracledb runs in thin mode, with nothing to install.
 */
export class SqlOracleSetup extends SqlSetup<
  SqlOracle,
  SqlOracleOptions,
  SqlOracleOptions,
  SqlOracleNative
> {}

/**
 * Loads Instant Client once per process; oracledb cannot load a second one, nor switch to thick
 * mode after a thin connection was made.
 */
class InstantClientLoader {
  private _libDir: string | undefined;
  private _isThinUsed = false;

  /** Notes that a connection opens in thin mode; no client can be loaded after it. */
  useThin(): void {
    if (this._libDir === undefined) {
      this._isThinUsed = true;
    }
  }

  /**
   * Switches oracledb to thick mode with the client of the folder.
   * @throws {DeveloperError} `leyyo.sql.oracle.client-dir` when another folder is loaded already,
   * `leyyo.sql.oracle.client-mode` after a thin connection, `leyyo.sql.oracle.client-load` when
   * the client cannot be loaded.
   */
  load(
    oracledb: Oracledb,
    options: InitialiseOptions & { readonly libDir: string },
    database: string,
  ): void {
    if (this._libDir !== undefined) {
      if (this._libDir !== options.libDir) {
        throw new DeveloperError(
          'leyyo.sql.oracle.client-dir',
          'Every Oracle connection of a process uses the same Instant Client folder',
          {
            database,
            libDir: options.libDir,
            loaded: this._libDir,
            hint: 'oracledb loads Instant Client once per process and cannot load a second one.',
            fix: `Give every Oracle connection the same libDir (SQL_ORACLE_LIB_DIR, SQL_ORACLE_{NAME}_LIB_DIR), here ${this._libDir}, or leave it out of all of them for thin mode.`,
          },
        );
      }
      return;
    }
    if (this._isThinUsed) {
      throw new DeveloperError(
        'leyyo.sql.oracle.client-mode',
        'Instant Client cannot be loaded after an Oracle connection opened in thin mode',
        {
          database,
          libDir: options.libDir,
          hint: 'oracledb cannot switch to thick mode once a connection opened in thin mode; every Oracle connection of a process uses one mode.',
          fix: 'Give every Oracle connection the same libDir (SQL_ORACLE_LIB_DIR, SQL_ORACLE_{NAME}_LIB_DIR), or leave it out of all of them for thin mode.',
        },
      );
    }
    try {
      oracledb.initOracleClient(options);
    } catch (e) {
      throw new DeveloperError(
        'leyyo.sql.oracle.client-load',
        'Oracle Instant Client could not be loaded from the folder',
        {
          database,
          libDir: options.libDir,
          reason: e instanceof Error ? e.message : String(e),
          hint: 'With libDir, oracledb runs in thick mode and loads Instant Client from that folder; it must hold the client of this platform.',
          fix: 'Point libDir (SQL_ORACLE_LIB_DIR) at the folder of an Instant Client for this platform and CPU (the reason param says what failed), or leave libDir out for thin mode, which needs nothing installed.',
        },
      );
    }
    this._libDir = options.libDir;
  }
}

const instantClient = new InstantClientLoader();

/** Error numbers of Oracle (`ORA-nnnnn`). */
const ERROR_NUMS: Readonly<Record<number, SqlErrorClass>> = {
  // unique, a unique index the rows already break (its message names no index)
  1: SqlDuplicateError,
  1452: SqlDuplicateError,
  // check, foreign key (parent missing, child found), NULL into or updated to NOT NULL
  2290: SqlIntegrityError,
  2291: SqlIntegrityError,
  2292: SqlIntegrityError,
  1400: SqlIntegrityError,
  1407: SqlIntegrityError,
  // deadlock, serialization failure
  60: SqlDeadlockError,
  8177: SqlDeadlockError,
  // invalid user or password, account locked or expired, no CREATE SESSION
  1017: SqlAuthenticationError,
  1005: SqlAuthenticationError,
  1045: SqlAuthenticationError,
  28000: SqlAuthenticationError,
  28001: SqlAuthenticationError,
  // cancelled (the call timeout of thick mode), the call timed out
  1013: SqlTimeoutError,
  3156: SqlTimeoutError,
  // end of file on the channel, not connected, connection lost, no listener, unknown service,
  // connect timeouts, starting up, not available, shutting down
  1033: SqlUnavailableError,
  1034: SqlUnavailableError,
  1089: SqlUnavailableError,
  3113: SqlUnavailableError,
  3114: SqlUnavailableError,
  3135: SqlUnavailableError,
  12170: SqlUnavailableError,
  12514: SqlUnavailableError,
  12528: SqlUnavailableError,
  12537: SqlUnavailableError,
  12541: SqlUnavailableError,
  12543: SqlUnavailableError,
  12545: SqlUnavailableError,
  // TNS: lost contact, what thick mode gives for a server that cannot be reached
  12547: SqlUnavailableError,
  // invalid SQL statement, missing keywords and expressions, invalid identifier, unknown table,
  // invalid number or date, value too large, PL/SQL compilation
  900: SqlQueryError,
  904: SqlQueryError,
  907: SqlQueryError,
  917: SqlQueryError,
  923: SqlQueryError,
  933: SqlQueryError,
  936: SqlQueryError,
  942: SqlQueryError,
  1438: SqlQueryError,
  1722: SqlQueryError,
  1756: SqlQueryError,
  1858: SqlQueryError,
  1861: SqlQueryError,
  6550: SqlQueryError,
  12899: SqlQueryError,
};

/** `RAISE_APPLICATION_ERROR` takes the numbers from 20000 to 20999. */
const USER_NUMS = { first: 20000, last: 20999 };
/** The longest string oracledb binds as a `VARCHAR2`; a longer one goes as a `CLOB`. */
const MAX_VARCHAR_BIND_BYTES = 32_767;

/** How long a call may take to break off after its `callTimeout`. */
const BREAK_GRACE_MS = 1000;

/**
 * Codes of oracledb (`NJS-xxx`) for a statement that ran out of time or a connection that broke,
 * timed out or was refused. oracledb rewrites the codes of its thick client before they reach the
 * caller (`adjustErrorXref` of `oracledb/lib/errors.js`): `DPI-1067` becomes `NJS-123`, `DPI-1080`
 * and the ORA codes of a lost session `NJS-500`, `DPI-1010` `NJS-003`; so only the NJS codes are
 * mapped, thin and thick mode alike.
 */
const CODES: Readonly<Record<string, SqlErrorClass>> = {
  // the call timeout of a statement (`callTimeout`)
  'NJS-123': SqlTimeoutError,
  // the pool's queueTimeout: the pool is busy, not the server down
  'NJS-040': SqlTimeoutError,
  // invalid or closed connection (`DPI-1010` of thick mode, not connected)
  'NJS-003': SqlUnavailableError,
  // connection closed or broken (`DPI-1080` and the ORA codes of a lost session)
  'NJS-500': SqlUnavailableError,
  // lost contact
  'NJS-501': SqlUnavailableError,
  // the connection could not be established
  'NJS-503': SqlUnavailableError,
  // connect timeout
  'NJS-510': SqlUnavailableError,
  // the listener refused the connection
  'NJS-511': SqlUnavailableError,
  // end of file on the channel
  'NJS-521': SqlUnavailableError,
  // the host cannot be resolved
  'NJS-530': SqlUnavailableError,
};

const CODE = /^ORA-(\d{5})/;
const CONSTRAINT = /\((?:[^.()]+\.)?([^.()]+)\)/; // unique constraint (APP.UQ_NAME) violated
const ORA_PREFIX = /^ORA-\d{5}: /;
// Oracle 23ai names the table and the columns: `... violated on table APP.USERS columns (EMAIL)`.
const KEY_COLUMNS = /violated on table (\S+) columns \(([^)]+)\)/;

/**
 * An Oracle database through an oracledb pool: `SqlOracle.create().configure(SQL_ORACLE_CONFIG)
 * .attach()` reads `SQL_ORACLE_*`, `.configure({ host, database, user, password })` takes the
 * options; in thin mode, or in thick mode on Oracle Instant Client with `libDir`. Parameters are
 * `:name` (an object) or `:1`, `:2`, ... (an array). Statements commit on their own; transactions
 * go through `native`.
 */
export class SqlOracle extends SqlBase<Pool, SqlOracleOptions> {
  private readonly _library: SqlOracleNative;
  /** The connections whose call outlived its time; nothing more is asked of them. */
  private readonly _stalled = new WeakSet<Connection>();
  private _timeoutMs: number | undefined;

  /** The setup of an Oracle database. */
  static create(name?: string): SqlOracleSetup {
    return new SqlOracleSetup(
      name,
      (settings, n, library) => new SqlOracle(n, settings, library),
      SqlOracleConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlOracleOptions, SqlOracleOptions>,
    library: SqlOracleNative | undefined,
  ) {
    super('oracle', name, settings, library);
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
  protected override toOptions(values: SqlOracleOptions): SqlOracleOptions {
    this._checkTransport(values);
    return values;
  }

  protected override readonly canAbortOpen = true;

  /** @throws {DeveloperError} `leyyo.sql.oracle.missing-connect`. */
  protected async open(options: SqlOracleOptions, signal?: AbortSignal): Promise<Pool> {
    if (signal === undefined) {
      return this._openPool(options);
    }
    signal.throwIfAborted();
    const canceled = Promise.withResolvers<never>();
    // Resolved by `_openPool` once the candidate pool is closed, or when none will exist.
    const released = Promise.withResolvers<undefined>();
    const opening = this._openPool(options, signal, released);
    void opening.then(
      () => undefined,
      () => {
        released.resolve(undefined);
      },
    );
    const onAbort = (): void => {
      void this._afterAbort(options, released.promise).then(() => {
        canceled.reject(
          new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' }),
        );
      });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([opening, canceled.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Waits after an aborted open until the pool being created is closed, so `close()` leaves none
   * behind; at most `connectTimeoutMs` (`SQL_TIMEOUT_DEFAULTS.connectMs` when it is unset or `0`):
   * creating the pool or its first connection takes no longer than that. A pool that is still not
   * closed then is logged, never waited for forever.
   */
  private async _afterAbort(options: SqlOracleOptions, released: Promise<unknown>): Promise<void> {
    const given = options.connectTimeoutMs ?? 0;
    const timeoutMs = given > 0 ? given : SQL_TIMEOUT_DEFAULTS.connectMs;
    if (!(await this.settlesWithin(released, timeoutMs))) {
      log.warn('The Oracle pool being opened did not close in time; it closes when it settles', {
        connection: this.name,
        driver: this.tech,
        timeoutMs,
      });
    }
  }

  private async _openPool(
    options: SqlOracleOptions,
    signal?: AbortSignal,
    released?: PromiseWithResolvers<undefined>,
  ): Promise<Pool> {
    // 5 min by default, a ceiling; `0` turns it off.
    const timeoutMs = options.statementTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.statementMs;
    this._timeoutMs = timeoutMs > 0 ? timeoutMs : undefined;
    const attributes = this._attributesOf(options);
    // Loaded on the first open: an application whose connection never opens never loads oracledb.
    const oracledb = await oracleLibrary.load();
    if (options.libDir === undefined) {
      // SqlHost opens the eager connections at once: the ones that load the client go first.
      await Promise.resolve();
      instantClient.useThin();
    } else {
      instantClient.load(oracledb, { ...this._library.client, libDir: options.libDir }, this.name);
    }
    signal?.throwIfAborted();
    const pool = await oracledb.createPool(attributes);
    let closingPool: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closingPool ??= pool
        .close(0)
        .catch((e: unknown) => {
          log.warn('An opening Oracle pool could not be closed', e, {
            connection: this.name,
            driver: this.tech,
          });
        })
        .finally(() => {
          released?.resolve(undefined);
        });
      return closingPool;
    };
    const onAbort = (): void => {
      void close();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      const connection = await pool.getConnection();
      if (signal?.aborted) {
        await connection.close({ drop: true }).catch(() => undefined);
        signal.throwIfAborted();
      }
      await connection.close();
      signal?.throwIfAborted();
    } catch (e) {
      await close();
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return pool;
  }

  /**
   * A connection in thick mode (`libDir`) opens at start unless its `eager` or `SQL_EAGER` says
   * otherwise: Instant Client is loaded once per process and never after a thin connection
   * opened, so it is loaded at start, before any thin connection opens on its first statement.
   */
  protected override eagerOf(options: SqlOracleOptions): boolean {
    return options.eager ?? (options.libDir !== undefined || super.eagerOf(options));
  }

  /** Oracle selects from `DUAL`. */
  protected override readonly pingSql: string = 'SELECT 1 FROM DUAL';

  protected async shut(native: Pool): Promise<void> {
    await native.close(10);
  }

  /**
   * One statement on a connection of the pool, given back after it. A statement that failed keeps
   * its own error: a failure to give back its connection (often the same broken connection) is
   * never what the caller hears.
   */
  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    const connection = await this._connectionOf(native);
    let result: SqlResult<R>;
    try {
      result = await this._statement<R>(connection, sql, params, true);
    } catch (e) {
      if (this._stalled.has(connection)) {
        this._drop(connection);
      } else {
        await connection.close().catch(() => undefined);
      }
      throw e;
    }
    await this._release(connection, 'run');
    return result;
  }

  /**
   * Gives a connection back after its work succeeded. The work stays done: a failed close is
   * logged, never reported as a failed statement or commit.
   */
  private async _release(connection: Connection, op: string): Promise<void> {
    try {
      await connection.close();
    } catch (e) {
      log.warn('An Oracle connection could not be given back', e, {
        connection: this.name,
        driver: this.tech,
        op,
      });
    }
  }

  /**
   * oracledb's `Connection` that holds the open transaction of this connection, or `undefined`
   * outside one.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). Leave `autoCommit` off in the options of its `execute` and
   * `executeMany` (it would commit the transaction), and never call its `commit`, `rollback` or
   * `close`.
   */
  override activeNative(candidate?: object): Connection | undefined {
    return super.activeNative(candidate) as Connection | undefined;
  }

  protected override poolMaxOf(native: Pool): number {
    return native.poolMax;
  }

  /**
   * A transaction on one connection of the pool. Oracle has two isolation levels: read
   * uncommitted runs as read committed, repeatable read as serializable, the next stronger one
   * (which the SQL standard allows); a read-only transaction is Oracle's `READ ONLY`. A batch is
   * `executeMany`, a stream `queryStream`.
   */
  protected override async begin(
    native: Pool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const connection = await this._connectionOf(native);
    try {
      const mode =
        options.isReadOnly === true
          ? 'READ ONLY'
          : options.isolation === undefined
            ? options.isReadOnly === false
              ? 'READ WRITE'
              : undefined
            : `ISOLATION LEVEL ${ISOLATION[options.isolation]}`;
      if (mode !== undefined) {
        await this._within(connection, connection.execute(`SET TRANSACTION ${mode}`));
      }
    } catch (e) {
      if (this._stalled.has(connection)) {
        this._drop(connection);
      } else {
        await connection.close().catch(() => undefined);
      }
      throw e;
    }
    return {
      native: connection,
      run: (sql, params) => this._statement(connection, sql, params, false),
      // A stalled close inside a transaction is left to its commit or rollback (`callTimeout`).
      stream: (sql, params) => this._rows(connection, sql, params, { isStalled: false }),
      batch: async (sql, paramSets) =>
        (
          await this._within(
            connection,
            connection.executeMany(sql, paramSets as BindParameters[], { autoCommit: false }),
          )
        ).rowsAffected ?? 0,
      commit: async () => {
        await this._within(connection, connection.commit());
        await this._release(connection, 'commit');
      },
      rollback: async () => {
        if (this._stalled.has(connection)) {
          // The session still runs a call: Oracle rolls back when it ends and the session is gone.
          this._drop(connection);
          return;
        }
        try {
          await this._within(connection, connection.rollback());
        } catch (e) {
          if (this._stalled.has(connection)) {
            this._drop(connection);
            throw e;
          }
          // A connection whose rollback failed is not given to another caller: the pool drops it.
          await connection.close({ drop: true }).catch(() => undefined);
          throw e;
        }
        await this._release(connection, 'rollback');
      },
    };
  }

  /**
   * The rows as they come, on a connection of its own (`queryStream`).
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: Pool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const connection = await this._connectionOf(native);
    let isRead = false;
    let hasFailed = false;
    // Written by `_rows` when the result set did not close in time.
    const cleanup = { isStalled: false };
    try {
      yield* this._rows<R>(connection, sql, params, cleanup);
      isRead = true;
    } catch (e) {
      hasFailed = true;
      throw e;
    } finally {
      if (cleanup.isStalled) {
        // The session holds a call the server does not answer: drop it, without waiting longer.
        const dropping = connection.close({ drop: true }).catch((e: unknown) => {
          log.warn('A stalled Oracle stream connection could not be dropped', e, {
            connection: this.name,
            driver: this.tech,
          });
        });
        await this.settlesWithin(dropping, STREAM_END_MS);
      } else if (isRead) {
        await connection.close();
      } else if (hasFailed) {
        // A failed cursor may leave the session unusable. Preserve the stream's error.
        await connection.close({ drop: true }).catch(() => undefined);
      } else {
        await connection.close().catch(() => undefined);
      }
    }
  }

  /**
   * The rows of a statement on a connection, as they come; broken off, its result set closes.
   * @yields {R} Each row.
   */
  private async *_rows<R>(
    connection: Connection,
    sql: string,
    params: SqlParams | undefined,
    cleanup: { isStalled: boolean },
  ): AsyncGenerator<R> {
    const oracledb = await oracleLibrary.load();
    const stream = connection.queryStream<R>(sql, this._binds(oracledb, params), {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });
    let hasFailed = false;
    try {
      for await (const row of stream.iterator({ destroyOnReturn: false })) {
        yield row as R;
      }
    } catch (e) {
      hasFailed = true;
      throw e;
    } finally {
      const closed = finished(stream, { cleanup: true });
      stream.destroy();
      // A server that never answers the close of the result set must not hold `return()`.
      if (!(await this.settlesWithin(closed, STREAM_END_MS))) {
        cleanup.isStalled = true;
      } else {
        await closed.catch((e: unknown) => {
          // A deliberate early destroy closes the cursor without a readable 'end' event.
          if (
            !hasFailed &&
            (stream.errored !== null || this.fieldOf(e, 'code') !== 'ERR_STREAM_PREMATURE_CLOSE')
          ) {
            throw e;
          }
        });
      }
    }
  }

  /**
   * A call within the statement timeout and a second. oracledb asks the server to break the call at
   * `callTimeout` and then waits for its answer, which a server that waits for a locked row gives
   * only once it has the lock (measured on 23ai, thin mode): the caller would wait with it.
   */
  private async _within<T>(connection: Connection, work: Promise<T>): Promise<T> {
    if (
      this._timeoutMs === undefined ||
      this._timeoutMs === 0 ||
      (await this.settlesWithin(work, Math.min(this._timeoutMs + BREAK_GRACE_MS, SQL_MAX_TIMER_MS)))
    ) {
      return work;
    }
    work.catch(() => undefined);
    this._stalled.add(connection);
    throw new SqlTimeoutError({
      connection: this.name,
      driver: this.tech,
      timeoutMs: this._timeoutMs,
    });
  }

  /** Gives a stalled connection up; it leaves the pool once the server answers its call. */
  private _drop(connection: Connection): void {
    connection.close({ drop: true }).catch((e: unknown) => {
      log.warn('A stalled Oracle connection could not be dropped', e, {
        connection: this.name,
        driver: this.tech,
      });
    });
  }

  /** A connection of the pool, with the statement timeout. */
  private async _connectionOf(native: Pool): Promise<Connection> {
    const connection = await native.getConnection();
    if (this._timeoutMs !== undefined) {
      connection.callTimeout = this._timeoutMs;
    }
    return connection;
  }

  /** One statement on a connection; committed at once outside a transaction. */
  private async _statement<R>(
    connection: Connection,
    sql: string,
    params: SqlParams | undefined,
    autoCommit: boolean,
  ): Promise<SqlResult<R>> {
    const oracledb = await oracleLibrary.load();
    const result = await this._within(
      connection,
      connection.execute<R>(sql, this._binds(oracledb, params), {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        autoCommit,
      }),
    );
    if (result.rows !== undefined) {
      return { rows: result.rows, affected: 0 };
    }
    const insertId = this._insertIdOf(result.outBinds);
    return {
      rows: [],
      affected: result.rowsAffected ?? 0,
      ...(insertId === undefined ? {} : { insertId }),
    };
  }

  /**
   * The id of `INSERT ... RETURNING id INTO :id`: the one out bind of the statement (oracledb gives
   * a DML's returned values as an array per bind), when it holds one number or string. Several out
   * binds, several rows or another value give none.
   */
  private _insertIdOf(outBinds: unknown): number | string | undefined {
    if (typeof outBinds !== 'object' || outBinds === null) {
      return undefined;
    }
    const values = Object.values(outBinds);
    if (values.length !== 1 || !Array.isArray(values[0]) || values[0].length !== 1) {
      return undefined;
    }
    const [id] = values[0] as unknown[];
    return typeof id === 'number' || typeof id === 'string' ? id : undefined;
  }

  /**
   * The binds of a statement: a string longer than a `VARCHAR2` bind takes (32767 bytes) goes as a
   * `CLOB`; oracledb would bind it as a `LONG`, which only a `LONG` column takes (ORA-01461), so a
   * JSON document or a text of more than 32 KiB could not be written.
   */
  private _binds(oracledb: Oracledb, params: SqlParams | undefined): BindParameters {
    const bind = (value: unknown): unknown =>
      typeof value === 'string' && Buffer.byteLength(value) > MAX_VARCHAR_BIND_BYTES
        ? { val: value, type: oracledb.DB_TYPE_CLOB }
        : value;
    if (params === undefined) {
      return [];
    }
    if (Array.isArray(params)) {
      return params.map(bind) as BindParameters;
    }
    return Object.fromEntries(
      Object.entries(params).map(([key, value]) => [key, bind(value)]),
    ) as BindParameters;
  }

  /** Oracle's savepoints have no release; they end with the transaction. */
  protected override savepointSql(name: string): {
    readonly save: string;
    readonly release?: string;
    readonly rollback: string;
  } {
    return { save: `SAVEPOINT ${name}`, rollback: `ROLLBACK TO SAVEPOINT ${name}` };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const num = this._numOf(e);
    if (num !== undefined && num >= USER_NUMS.first && num <= USER_NUMS.last) {
      return SqlRaisedError;
    }
    const byNum = num === undefined ? undefined : ERROR_NUMS[num];
    if (byNum !== undefined) {
      return byNum;
    }
    // A number the map does not know may still come with a code of oracledb (NJS-500, ...).
    const code = this.fieldOf(e, 'code');
    const byCode = typeof code === 'string' ? CODES[code] : undefined;
    if (byCode !== undefined) {
      return byCode;
    }
    if (this.isNetworkCode(code)) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  protected override constraintOf(e: unknown): string | undefined {
    if (!(e instanceof Error) || !this.isConstraintFailure(e)) {
      return undefined;
    }
    return CONSTRAINT.exec(e.message)?.[1];
  }

  /** The table of a taken key, from the message of Oracle 23ai; older ones name only the constraint. */
  protected override tableOf(e: unknown): string | undefined {
    const table = e instanceof Error ? KEY_COLUMNS.exec(e.message)?.[1] : undefined;
    return table === undefined ? undefined : this._lowerOf(this.nameOf(table));
  }

  /**
   * The columns of a taken key, from the message of Oracle 23ai (never their values); before it,
   * the fields come from `.uniques(...)` of the setup.
   */
  protected override fieldsOf(e: unknown): readonly string[] | undefined {
    const columns = e instanceof Error ? KEY_COLUMNS.exec(e.message)?.[2] : undefined;
    if (columns === undefined) {
      return undefined;
    }
    const names = columns.split(',').map((i) => this._lowerOf(this.nameOf(i)));
    return names.every((i): i is string => i !== undefined) ? names : undefined;
  }

  /**
   * A name Oracle wrote in capitals because it was created unquoted (`EMAIL`), as the code writes
   * it (`email`); a quoted name in mixed case stays as it is.
   */
  private _lowerOf(name: string | undefined): string | undefined {
    if (name === undefined) {
      return undefined;
    }
    return name === name.toUpperCase() ? name.toLowerCase() : name;
  }

  /** The first line of the message, without its `ORA-2xxxx: ` and the `ORA-06512` stack lines. */
  protected override raisedMessageOf(e: unknown): string | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    return (e.message.split('\n')[0] ?? '').replace(ORA_PREFIX, '');
  }

  /**
   * The pool attributes: those of `.native(...)` with the options over them. Without them a caller
   * waits at most 10 s for a free connection (`queueTimeout`, `SQL_TIMEOUT_DEFAULTS.acquireMs`;
   * oracledb's own default is 60 s, `0` waits as long as it takes).
   */
  private _attributesOf(sql: SqlOracleOptions): PoolAttributes {
    const own = this._library.pool ?? {};
    const connectString = sql.connectString ?? own.connectString ?? this._connectStringOf(sql);
    const leyyo: PoolAttributes = {
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      connectString,
      ...(sql.pool?.min === undefined ? {} : { poolMin: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { poolMax: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { poolTimeout: Math.ceil(sql.pool.idleTimeoutMs / 1000) }),
      ...(sql.pool?.acquireTimeoutMs === undefined
        ? {}
        : { queueTimeout: sql.pool.acquireTimeoutMs }),
    };
    const overridden = Object.keys(leyyo).filter(
      (k) => k !== 'connectString' && own[k as keyof PoolAttributes] !== undefined,
    );
    if (overridden.length > 0) {
      log.warn('Options of .native(...) are overridden by the options', {
        connection: this.name,
        driver: this.tech,
        options: overridden,
      });
    }
    return { queueTimeout: SQL_TIMEOUT_DEFAULTS.acquireMs, ...own, ...leyyo };
  }

  /**
   * An Easy Connect string from the options: `[tcps://]host[:port]/service?connect_timeout=s`.
   * @throws {DeveloperError} `leyyo.sql.oracle.missing-connect` without a host or a service.
   */
  private _connectStringOf(sql: SqlOracleOptions): string {
    if (sql.host === undefined || sql.database === undefined) {
      throw new DeveloperError(
        'leyyo.sql.oracle.missing-connect',
        'An Oracle connection needs host and database, or connectString',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'oracledb needs a connect string; it is built from host and database (the service), unless connectString is given.',
          fix: 'Set SQL_ORACLE_HOST and SQL_ORACLE_DATABASE (SQL_ORACLE_{NAME}_HOST, _DATABASE for a named connection), or .configure({ host, database, user, ... }).\nFor a TNS alias or a full descriptor set connectString (SQL_ORACLE_CONNECT_STRING) instead.',
        },
      );
    }
    const scheme = this._isTcps(sql) ? 'tcps://' : '';
    const port = sql.port === undefined ? '' : `:${String(sql.port)}`;
    // 10 s by default (`SQL_TIMEOUT_DEFAULTS.connectMs`); `0` leaves oracledb's own.
    const connectMs = sql.connectTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.connectMs;
    const timeout = connectMs > 0 ? `?connect_timeout=${String(Math.ceil(connectMs / 1000))}` : '';
    return `${scheme}${sql.host}${port}/${sql.database}${timeout}`;
  }

  /** Whether a connect string built from the options uses TCPS: `ssl`, else on off loopback. */
  private _isTcps(sql: SqlOracleOptions): boolean {
    return sql.ssl ?? (sql.host !== undefined && !transportPolicy.isLoopback(sql.host));
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes over TCPS with the server's certificate and name verified, unless it has an exception
   * (`insecure`). A connect string is read for its protocol (`tcps://`, `(PROTOCOL=TCPS)`), its
   * hosts (`HOST=`) and `ssl_server_dn_match`; a TNS alias names no host (oracledb resolves it from
   * `tnsnames.ora`), so it is not checked here. Without a host or a connect string the open fails
   * on its own (`leyyo.sql.oracle.missing-connect`).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(sql: SqlOracleOptions): void {
    const own = this._library.pool ?? {};
    const given = sql.connectString ?? own.connectString;
    let hosts: string[];
    let isTcps: boolean;
    let isDnSkipped = own.sslServerDNMatch === false;
    if (given === undefined) {
      if (sql.host === undefined) {
        return;
      }
      hosts = [sql.port === undefined ? sql.host : `${sql.host}:${String(sql.port)}`];
      isTcps = this._isTcps(sql);
    } else {
      const descriptorHosts = [...given.matchAll(/\(\s*HOST\s*=\s*([^)\s]+)\s*\)/gi)].map(
        (i) => i[1] ?? '',
      );
      const easy = /^(?:(tcps?):\/\/)?([^/:?()\s]+|\[[^\]]+\])(?::\d+)?(?:[/?]|$)/i.exec(given);
      if (descriptorHosts.length > 0) {
        hosts = descriptorHosts;
        isTcps = /\(\s*PROTOCOL\s*=\s*TCPS\s*\)/i.test(given);
      } else if (easy !== null && (/[/:]/.test(given) || easy[1] !== undefined)) {
        hosts = [easy[2] ?? ''];
        isTcps = easy[1]?.toLowerCase() === 'tcps';
      } else {
        return; // a TNS alias
      }
      isDnSkipped ||= /ssl_server_dn_match\s*=\s*(false|off|no)\b/i.test(given);
    }
    const tls: TransportTls = !isTcps ? 'none' : isDnSkipped ? 'unverified' : 'verified';
    // The first host that leaves the machine decides; all on loopback go as they are.
    const address = hosts.find((i) => !transportPolicy.isLoopback(i)) ?? hosts[0] ?? '';
    transportPolicy.check({
      kind: 'oracle',
      name: this.name,
      address,
      tls,
      hasCredentials: sql.password !== undefined || own.password !== undefined,
      insecure: sql.insecure,
      setting:
        'SQL_ORACLE_SSL, a tcps:// SQL_ORACLE_CONNECT_STRING (a private CA: the walletLocation of .native({ pool })), or SQL_ORACLE_INSECURE_REASON',
    });
  }

  /** The Oracle error number: `errorNum`, or the `ORA-nnnnn` the message starts with. */
  private _numOf(e: unknown): number | undefined {
    const num = this.fieldOf(e, 'errorNum');
    if (typeof num === 'number' && num > 0) {
      return num;
    }
    const found = e instanceof Error ? CODE.exec(e.message) : null;
    return found === null ? undefined : Number(found[1]);
  }
}
