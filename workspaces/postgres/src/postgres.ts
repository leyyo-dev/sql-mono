import { BaseError, DeveloperError, logger, transportPolicy, type TransportTls } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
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
import type { Notification, Pool, PoolClient, PoolConfig } from 'pg';
import { SqlPostgresConfig, type SqlPostgresOptions } from './config/postgres.config.ts';
import { sessionLimits } from './session-limits.ts';

/** The parameters of a pg connection string that set TLS, read by pg over the `ssl` option. */
const STRING_TLS_KEYS: readonly string[] = [
  'sslmode',
  'ssl',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslpassword',
  'uselibpqcompat',
];

const log = logger.named('leyyo.sql.SqlPostgres');

/**
 * The setup of `SqlPostgres`: `.configure(...)`, `.native(...)` with pg's pool options (`ssl`
 * details, `application_name`, ...), `.attach()`.
 */
export class SqlPostgresSetup extends SqlSetup<
  SqlPostgres,
  SqlPostgresOptions,
  SqlPostgresOptions,
  PoolConfig
> {}

/** The columns of a taken key in the `detail` of the error: `Key (email)=(a@b.c) already exists.` */
const KEY_DETAIL = /^Key \((.+?)\)=\(/;

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const CODES: Readonly<Record<string, SqlErrorClass>> = {
  // unique_violation, exclusion_violation (a row that overlaps one already there)
  '23505': SqlDuplicateError,
  '23P01': SqlDuplicateError,
  P0001: SqlRaisedError,
  '57P01': SqlUnavailableError,
  '57P02': SqlUnavailableError,
  '57P03': SqlUnavailableError,
  '57014': SqlTimeoutError,
  '40P01': SqlDeadlockError,
  '40001': SqlDeadlockError,
};

/** SQLSTATE classes, the first two characters of the code. */
const CODE_CLASSES: Readonly<Record<string, SqlErrorClass>> = {
  '08': SqlUnavailableError,
  // insufficient_resources: too many connections, out of memory, disk full; the server is busy,
  // not down, so it never marks the connection down
  '53': SqlQuotaError,
  '28': SqlAuthenticationError,
  // not_null, foreign_key, check and restrict violations
  '23': SqlIntegrityError,
  '22': SqlQueryError,
  '42': SqlQueryError,
};

/** When TCP keepalive first asks an idle peer (10 s); the system's own default is 2 hours. */
const KEEP_ALIVE_DELAY_MS = 10_000;
/** How long past `statement_timeout` the client waits for the server to end the statement itself. */
const SILENT_SERVER_MS = 10_000;
/** The longest time a Node.js timer takes. */
const LONGEST_TIMER_MS = 2_147_483_647;
/** pg's error for a statement past its `query_timeout`. */
const SILENT_MESSAGE = 'Query read timeout';
/** The message of pg-pool when no client of the pool got free in time. */
const POOL_TIMEOUT_MESSAGE = /timeout exceeded when trying to connect/i;

/** Messages of pg for a connection that broke or could not be made. */
const CONNECTION_MESSAGES = [
  /connection terminated/i,
  /not queryable/i,
  /timeout expired/i,
  /connection timeout/i,
];

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** A channel of `LISTEN`: a plain lowercase identifier, written into the statement as it is. */
const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;

/** A `LISTEN` of `SqlPostgres.listen`: the client it holds until `stop`. */
export interface SqlPostgresListener {
  /** The channel it listens to. */
  readonly channel: string;
  /**
   * Ends the `LISTEN` and gives its client back to the pool (one that does not answer
   * `UNLISTEN` within a second is discarded). Calling it again, or after the client was lost,
   * does nothing.
   */
  stop(): Promise<void>;
}

/** The callbacks of `SqlPostgres.listen` besides the message. */
export interface SqlPostgresListenOptions {
  /**
   * Told once when the client of the listener breaks (the server went away, the session was
   * ended): the listener is over then, its client discarded, and a new `listen` is needed. Never
   * told after `stop`, nor when the connection closes.
   */
  readonly onLost?: (error: BaseError) => void;
}

/** The rows a stream fetches at a time. */
const CURSOR_ROWS = 500;

/**
 * How long a broken-off stream waits for the ROLLBACK that ends its cursor before it discards the
 * client. A healthy server answers in milliseconds; a peer silent this long has stalled, and a
 * fresh client is cheaper than holding the reader's `return()` and the checkout.
 */
const STREAM_END_MS = 1_000;

/**
 * A PostgreSQL database through a pg pool: `SqlPostgres.create().configure(SQL_POSTGRES_CONFIG)
 * .attach()` reads `SQL_POSTGRES_*`, `.configure({ host, database, user, password })` takes the
 * options. Parameters are positional, `$1`, `$2`, ... (an array).
 * A transaction runs on one client of the pool; a stream reads through a server-side cursor.
 */
export class SqlPostgres extends SqlBase<Pool, SqlPostgresOptions> {
  private _cursors = 0;
  private readonly _library: PoolConfig;
  /** The stops of the listeners that hold a client, ended before the pool (`shut`). */
  private readonly _listeners = new Set<() => Promise<void>>();
  private _acquireTimeoutMs: number = SQL_TIMEOUT_DEFAULTS.acquireMs;
  /** The driver's own wait for a silent server; `undefined` when it has none, or `.native` set it. */
  private _silentAfterMs: number | undefined = SQL_TIMEOUT_DEFAULTS.statementMs + SILENT_SERVER_MS;

  /** The setup of a PostgreSQL database. */
  static create(name?: string): SqlPostgresSetup {
    return new SqlPostgresSetup(
      name,
      (settings, n, library) => new SqlPostgres(n, settings, library),
      SqlPostgresConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlPostgresOptions, SqlPostgresOptions>,
    library: PoolConfig | undefined,
  ) {
    super('postgres', name, settings, library);
    this._library = library ?? {};
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`,
   * `leyyo.sql.postgres.connection-string-tls`.
   */
  protected override toOptions(values: SqlPostgresOptions): SqlPostgresOptions {
    this._checkTransport(values);
    return values;
  }

  protected override readonly canAbortOpen = true;

  protected async open(options: SqlPostgresOptions, signal?: AbortSignal): Promise<Pool> {
    signal?.throwIfAborted();
    this._acquireTimeoutMs = options.pool?.acquireTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.acquireMs;
    // Loaded on the first open: an application whose connection never opens never loads pg.
    const { default: pg } = await import('pg');
    signal?.throwIfAborted();
    const pool = new pg.Pool(this._configOf(options));
    // pg-pool listens to the errors of a client only while it is idle; a client that breaks while
    // it is checked out (a transaction, a stream, a statement of Kysely or knex) emits with nobody
    // listening, and the process would exit. So every client keeps a listener of its own for its
    // whole life. It logs the first error only (a broken connection may emit again); the query
    // that runs fails by itself, and pg-pool drops a client that is no longer queryable.
    pool.on('connect', (client) => {
      let hasFailed = false;
      client.on('error', (e) => {
        if (!hasFailed) {
          hasFailed = true;
          log.warn('A PostgreSQL connection failed', this.mapError(e, 'connection'));
        }
      });
    });
    // An idle client that breaks emits on the pool too; without a listener the process would exit.
    // Its own listener has logged it already.
    pool.on('error', () => undefined);
    let client: PoolClient | undefined;
    const discard = (): void => {
      const pending = client;
      client = undefined;
      pending?.release(true);
    };
    const canceled = Promise.withResolvers<never>();
    const onAbort = (): void => {
      canceled.reject(
        new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' }),
      );
      discard();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // A client that comes after the abort is destroyed by the probe itself.
      const probe = (async () => {
        client = await pool.connect();
        signal?.throwIfAborted();
        await client.query('SELECT 1');
        signal?.throwIfAborted();
        client.release();
        client = undefined;
      })().catch((e: unknown) => {
        discard();
        throw e;
      });
      await Promise.race([probe, canceled.promise]);
    } catch (e) {
      const ending = pool.end().catch(() => undefined);
      if (signal?.aborted !== true) {
        await ending;
      }
      if (signal?.aborted) {
        throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' });
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return pool;
  }

  protected async shut(native: Pool): Promise<void> {
    // A listener holds a client, and pg's pool ends only when every client came back.
    await Promise.all([...this._listeners].map((stop) => stop()));
    await native.end();
  }

  /**
   * Listens to the notifications of `channel` (`NOTIFY channel, 'payload'`, `pg_notify`) on a
   * client of the pool held for it alone, until `stop`: each one's payload goes to `onMessage`. A
   * notification sent in a transaction comes at its commit, never for a rollback. The client
   * counts against `pool.max` while it listens; the connection's close stops the listeners first.
   * A client that breaks is not opened again here: `onLost` says so, and the caller listens anew.
   * @param channel A lowercase identifier (`[a-z_][a-z0-9_]*`, at most 63 characters).
   * @throws {DeveloperError} `leyyo.sql.postgres.invalid-channel` for another channel;
   * {SqlUnavailableError}, {SqlTimeoutError} and the other error classes of the connection when
   * no client could be taken or the `LISTEN` failed.
   */
  async listen(
    channel: string,
    onMessage: (payload: string) => void,
    options: SqlPostgresListenOptions = {},
  ): Promise<SqlPostgresListener> {
    if (!CHANNEL.test(channel)) {
      throw new DeveloperError(
        'leyyo.sql.postgres.invalid-channel',
        `The channel ${channel} is not a plain lowercase identifier`,
        {
          connection: this.name,
          driver: this.tech,
          channel,
          hint: 'LISTEN takes an identifier, not a parameter, so the channel goes into the statement as it is: lowercase letters, digits and _ (at most 63).',
          fix: "Name a plain channel: db.listen('orders_changed', (payload) => ...).",
        },
      );
    }
    await this.connect();
    let client: PoolClient;
    try {
      client = await this._clientOf(this.native);
    } catch (e) {
      throw this.mapError(e, 'listen');
    }
    let isOver = false;
    const onNotification = (message: Notification): void => {
      if (isOver || message.channel !== channel) {
        return;
      }
      try {
        onMessage(message.payload ?? '');
      } catch (e) {
        log.warn('A PostgreSQL notification handler failed', BaseError.cast(e), {
          connection: this.name,
          driver: this.tech,
          channel,
        });
      }
    };
    const detach = (): void => {
      client.off('notification', onNotification);
      client.off('error', onLost);
      client.off('end', onEnd);
      this._listeners.delete(stop);
    };
    const lose = (e: unknown): void => {
      if (isOver) {
        return;
      }
      isOver = true;
      detach();
      client.release(true);
      try {
        options.onLost?.(this.mapError(e, 'listen'));
      } catch (failure) {
        log.warn(
          'A PostgreSQL listener could not report its lost client',
          BaseError.cast(failure),
          {
            connection: this.name,
            driver: this.tech,
            channel,
          },
        );
      }
    };
    const onLost = (e: Error): void => {
      lose(e);
    };
    const onEnd = (): void => {
      lose(new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'listen' }));
    };
    const stop = async (): Promise<void> => {
      if (isOver) {
        return;
      }
      isOver = true;
      detach();
      let failure: Error | boolean | undefined;
      const unlisten = client.query(`UNLISTEN ${channel}`).then(
        () => undefined,
        (e: unknown) => {
          failure = e instanceof Error ? e : true;
        },
      );
      if (await this.settlesWithin(unlisten, STREAM_END_MS)) {
        client.release(failure);
        return;
      }
      client.release(true);
      client.connection.stream.destroy();
    };
    client.on('notification', onNotification);
    client.on('error', onLost);
    client.on('end', onEnd);
    this._listeners.add(stop);
    try {
      await client.query(`LISTEN ${channel}`);
    } catch (e) {
      isOver = true;
      detach();
      client.release(e instanceof Error ? e : true);
      throw this.mapError(e, 'listen');
    }
    return { channel, stop };
  }

  /** One statement on a client of the pool, taken within the acquire timeout. */
  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    const client = await this._clientOf(native);
    try {
      const result = await this._query<R>(client, sql, params);
      client.release();
      return result;
    } catch (e) {
      // As pg's pool.query does: a client whose statement failed is not given out again.
      client.release(e instanceof Error ? e : true);
      throw e;
    }
  }

  /**
   * pg's `PoolClient` that holds the open transaction of this connection (`BEGIN` ran on it), or
   * `undefined` outside one: `drizzle(db.activeNative() ?? db.native)`, `client.query(...)`.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). Never call its `release()`; the transaction does, after its
   * `COMMIT` or `ROLLBACK`.
   */
  override activeNative(candidate?: object): PoolClient | undefined {
    return super.activeNative(candidate) as PoolClient | undefined;
  }

  /**
   * A client of the pool, waited for at most `pool.acquireTimeoutMs`. pg's pool also ends the wait
   * at `connectTimeoutMs` (it has one timer for opening a client and for waiting for a free one).
   * @throws {SqlTimeoutError} when no client got free in time.
   */
  private _clientOf(native: Pool): Promise<PoolClient> {
    const connecting = native.connect().catch((e: unknown) => {
      if (e instanceof Error && POOL_TIMEOUT_MESSAGE.test(e.message)) {
        // pg's own end of the wait: no statement was sent, so the error speaks of the pool.
        throw new SqlTimeoutError(`SQL database ${this.name} had no free connection in time`, {
          connection: this.name,
          driver: this.tech,
          op: 'acquire',
        });
      }
      throw e;
    });
    return this.acquireWithin(connecting, this._acquireTimeoutMs, (client) => {
      client.release();
    });
  }

  /** Whether the server did not answer a statement in time (`query_timeout`): its client is lost. */
  private _isSilent(e: unknown): boolean {
    return e instanceof Error && e.message === SILENT_MESSAGE;
  }

  /**
   * A listener holds its client until it stops. A pool without `options` (a stand-in of a test, a
   * library that only looks like pg) tells no size, so nothing is limited.
   */
  protected override poolMaxOf(native: {
    readonly options?: { readonly max: number };
  }): number | undefined {
    const max = native.options?.max;
    return max === undefined ? undefined : max - this._listeners.size;
  }

  protected override async begin(
    native: Pool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const client = await this._clientOf(native);
    try {
      await client.query(`BEGIN${this._modeOf(options)}`);
    } catch (e) {
      client.release(e instanceof Error ? e : true);
      throw e;
    }
    sessionLimits.beginTransaction(client);
    let isReleased = false;
    let isCommitted = false;
    const release = (e?: unknown): void => {
      if (!isReleased) {
        isReleased = true;
        sessionLimits.endTransaction(client, isCommitted);
        client.release(e === undefined ? undefined : e instanceof Error ? e : true);
      }
    };
    return {
      native: client,
      run: async (sql, params) => {
        try {
          return await this._query(client, sql, params);
        } catch (e) {
          if (this._isSilent(e)) {
            // A ROLLBACK would wait behind the statement: the client goes with its socket, and the
            // server rolls back when it finds the connection gone.
            release(e);
          }
          throw e;
        }
      },
      stream: (sql, params) => this._cursor(client, sql, params, release),
      commit: async () => {
        // Deferred constraints are checked here: it may take as long as the session allows.
        const limit = this._raisedLimitOf(sessionLimits.of(client));
        const answer = await (
          limit === undefined ? client.query('COMMIT') : client.query({ text: 'COMMIT', ...limit })
        ).catch((e: unknown) => {
          if (this._isSilent(e)) {
            release(e);
          }
          throw e;
        });
        if (answer.command === 'ROLLBACK') {
          // An aborted transaction (a statement of it failed) answers COMMIT with ROLLBACK.
          throw this._rolledBack();
        }
        isCommitted = true;
        release();
      },
      rollback: async () => {
        if (isReleased) {
          return;
        }
        try {
          await client.query('ROLLBACK');
          release();
        } catch (e) {
          // A connection whose rollback failed is not given to another caller.
          release(e);
          throw e;
        }
      },
    };
  }

  /**
   * The rows through a server-side cursor, a few at a time, on a client of its own in a read
   * transaction; breaking off rolls it back and gives the client back (`_endStream`).
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: Pool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    this._assertPositional(params);
    const client = await this._clientOf(native);
    let isEnded = false;
    let isCommitted = false;
    try {
      await client.query('BEGIN');
      sessionLimits.beginTransaction(client);
      // COMMIT closes the cursor; a broken-off stream's ROLLBACK does.
      yield* this._cursor<R>(client, sql, params);
      const answer = await client.query('COMMIT');
      isEnded = true;
      if (answer.command === 'ROLLBACK') {
        throw this._rolledBack();
      }
      isCommitted = true;
    } finally {
      sessionLimits.endTransaction(client, isCommitted);
      if (isEnded) {
        client.release();
      } else {
        await this._endStream(client);
      }
    }
  }

  /**
   * Ends a stream that was broken off or failed: ROLLBACK closes its cursor and transaction, and a
   * client that answers in `STREAM_END_MS` goes back to the pool (one whose ROLLBACK failed is not
   * given out again). A peer that stopped answering costs the client: it is discarded and its
   * socket destroyed, so the reader's `return()` never hangs.
   */
  private async _endStream(client: PoolClient): Promise<void> {
    let failure: Error | boolean | undefined;
    const rollback = client.query('ROLLBACK').then(
      () => undefined,
      (e: unknown) => {
        failure = e instanceof Error ? e : true;
      },
    );
    if (await this.settlesWithin(rollback, STREAM_END_MS)) {
      client.release(failure);
      return;
    }
    client.release(true);
    client.connection.stream.destroy();
  }

  /**
   * The error of a COMMIT that PostgreSQL answered with ROLLBACK (a statement of the transaction
   * failed and the work went on): nothing was written.
   */
  private _rolledBack(): SqlDatabaseError {
    return new SqlDatabaseError({ connection: this.name, driver: this.tech, op: 'commit' });
  }

  /**
   * The rows of a statement through a cursor of the transaction the client is in. With `release`
   * the transaction goes on after it: the cursor is closed, and a client whose server stopped
   * answering is let go, as `run` does; a CLOSE or ROLLBACK would wait behind the lost statement.
   * @yields {R} Each row.
   */
  private async *_cursor<R>(
    client: PoolClient,
    sql: string,
    params?: SqlParams,
    release?: (e: unknown) => void,
  ): AsyncGenerator<R> {
    const name = `leyyo_cursor_${String(++this._cursors)}`;
    const server = { isSilent: false };
    const watched = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work;
      } catch (e) {
        if (this._isSilent(e)) {
          server.isSilent = true;
          release?.(e);
        }
        throw e;
      }
    };
    await watched(this._query(client, `DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`, params));
    try {
      for (;;) {
        const { rows } = await watched(
          this._query(client, `FETCH ${String(CURSOR_ROWS)} FROM ${name}`),
        );
        yield* rows as R[];
        if (rows.length < CURSOR_ROWS) {
          return;
        }
      }
    } finally {
      if (release !== undefined && !server.isSilent) {
        await watched(client.query(`CLOSE ${name}`)).catch(() => undefined);
      }
    }
  }

  /** The words after `BEGIN` of the options. */
  private _modeOf(options: SqlTransactionOptions): string {
    const parts = [
      ...(options.isolation === undefined
        ? []
        : [`ISOLATION LEVEL ${SQL_ISOLATION_LEVELS[options.isolation]}`]),
      ...(options.isReadOnly === undefined
        ? []
        : [options.isReadOnly ? 'READ ONLY' : 'READ WRITE']),
    ];
    return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
  }

  /** One statement on the pool or on a client of it. */
  private async _query<R>(
    target: Pool | PoolClient,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    this._assertPositional(params);
    // The pool gives any of its clients: a setting is known only for a client that is held.
    const held = 'release' in target ? target : undefined;
    const limit =
      held === undefined
        ? undefined
        : this._raisedLimitOf(sessionLimits.isLiftedIn(sql) ? Infinity : sessionLimits.of(held));
    const result = await (limit !== undefined
      ? target.query({
          text: sql,
          ...(params === undefined ? {} : { values: [...params] }),
          ...limit,
        })
      : params === undefined
        ? target.query(sql)
        : target.query(sql, [...params]));
    if (held !== undefined) {
      sessionLimits.note(held, sql);
    }
    const isRead = result.command === 'SELECT';
    return { rows: result.rows as R[], affected: isRead ? 0 : (result.rowCount ?? 0) };
  }

  /**
   * The wait for a silent server (`query_timeout`) of a client whose session set a longer
   * `statement_timeout` than the connection has; `undefined` when the connection's own fits.
   */
  private _raisedLimitOf(
    limit: number | undefined,
  ): { readonly query_timeout: number } | undefined {
    if (limit === undefined || this._silentAfterMs === undefined) {
      return undefined;
    }
    const waitMs = Math.min(limit + SILENT_SERVER_MS, LONGEST_TIMER_MS);
    return waitMs <= this._silentAfterMs ? undefined : { query_timeout: waitMs };
  }

  private _assertPositional(
    params: SqlParams | undefined,
  ): asserts params is readonly unknown[] | undefined {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.sql.postgres.named-params',
        'PostgreSQL takes positional parameters ($1, $2, ...) as an array',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'node-postgres binds only positional parameters ($1, $2, ...), given as an array in their order.',
          fix: "Write $1, $2, ... in the statement and pass an array: db.execute('SELECT * FROM users WHERE id = $1 AND status = $2', [id, status]).",
        },
      );
    }
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const code = this.fieldOf(e, 'code');
    if (typeof code === 'string' && SQLSTATE.test(code)) {
      return CODES[code] ?? CODE_CLASSES[code.slice(0, 2)];
    }
    if (this.isNetworkCode(code)) {
      return SqlUnavailableError;
    }
    if (e instanceof Error && (POOL_TIMEOUT_MESSAGE.test(e.message) || this._isSilent(e))) {
      // the pool is busy, not the server down; or the server did not answer a statement
      return SqlTimeoutError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  /**
   * The columns of a taken key from the `detail` of the error: `Key (org_id, email)=(...)` gives
   * `org_id` and `email` (the values are left out); none for a key over an expression.
   */
  protected override fieldsOf(e: unknown): readonly string[] | undefined {
    const detail = this.fieldOf(e, 'detail');
    const columns = typeof detail === 'string' ? KEY_DETAIL.exec(detail)?.[1] : undefined;
    if (columns === undefined) {
      return undefined;
    }
    const names = columns.split(',').map((i) => this.nameOf(i));
    return names.every((i): i is string => i !== undefined) ? names : undefined;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes with TLS and the certificate verified, unless it has an exception (`insecure`).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(sql: SqlPostgresOptions): void {
    this._refuseStringTls();
    const { ssl } = this._sslOf(sql);
    const tls: TransportTls =
      ssl === undefined || ssl === false
        ? 'none'
        : ssl !== true && ssl.rejectUnauthorized === false
          ? 'unverified'
          : 'verified';
    const { host, port } = this._targetOf(sql);
    transportPolicy.check({
      kind: 'postgres',
      name: this.name,
      address:
        port === undefined || host.startsWith('/')
          ? host
          : `${host.includes(':') ? `[${host}]` : host}:${port}`,
      tls,
      hasCredentials: sql.password !== undefined,
      insecure: sql.insecure,
      setting:
        'SQL_POSTGRES_SSL, the ssl of .native(...) (a private CA: ssl: { ca }), or SQL_POSTGRES_INSECURE_REASON',
    });
  }

  /**
   * Refuses a `connectionString` of `.native(...)` that sets TLS itself: pg's parse of the string
   * wins over `ssl` (`sslmode=disable` turns TLS off, `no-verify` takes any certificate), so the
   * transport policy would judge a connection pg does not make.
   * @throws {DeveloperError} `leyyo.sql.postgres.connection-string-tls`.
   */
  private _refuseStringTls(): void {
    const value = this._library.connectionString;
    if (value === undefined || value === '' || value.startsWith('/')) {
      return;
    }
    const url = this._urlOf(value) ?? this._urlOf(value.replace('@/', '@___DUMMY___/'));
    const keys = [...(url?.searchParams.keys() ?? [])].filter((k) => STRING_TLS_KEYS.includes(k));
    if (keys.length === 0) {
      return;
    }
    throw new DeveloperError(
      'leyyo.sql.postgres.connection-string-tls',
      `The connectionString of .native(...) of the SQL connection "${this.name}" sets TLS itself`,
      {
        connection: this.name,
        driver: this.tech,
        keys,
        hint: "pg reads the string's TLS parameters over the ssl option, so the transport policy would report TLS that pg does not use (or miss TLS it does).",
        fix: 'Leave sslmode, ssl, sslcert, sslkey and sslrootcert out of the string and give TLS through ssl: SQL_POSTGRES_SSL, or ssl: { ca, cert, key } of .native(...).',
      },
    );
  }

  /**
   * The `ssl` of pg: off with `ssl: false`; with `ssl: true` the one of `.native(...)`, else
   * verified TLS; when `ssl` is missing, the one of `.native(...)`, else verified TLS off loopback
   * and nothing on loopback (pg reads `PGSSLMODE` then).
   */
  private _sslOf(sql: SqlPostgresOptions): Pick<PoolConfig, 'ssl'> {
    const own = this._library.ssl;
    if (sql.ssl === false) {
      return { ssl: false };
    }
    if (sql.ssl === true || !transportPolicy.isLoopback(this._targetOf(sql).host)) {
      return { ssl: own ?? true };
    }
    return own === undefined ? {} : { ssl: own };
  }

  /**
   * The server pg connects to: a `connectionString` of `.native(...)` wins over the options, as in
   * pg (its host and port); else the options, an empty host being `localhost` (`_hostOf`). A
   * connection string without a host stays empty and the policy refuses it, since pg would take
   * `PGHOST` there. A host that starts with `/` is the folder of a Unix socket.
   */
  private _targetOf(sql: SqlPostgresOptions): { host: string; port: string | undefined } {
    return (
      this._connectionOf(this._library.connectionString) ?? {
        host: this._hostOf(sql),
        port: sql.port?.toString(),
      }
    );
  }

  /**
   * The host pg gets: an empty one is `localhost`. pg would read `PGHOST` for it; variables come
   * through the config instead (its host has `PGHOST` as an alias), so the transport policy checks
   * the server pg really reaches.
   */
  private _hostOf(sql: SqlPostgresOptions): string {
    return sql.host === '' ? 'localhost' : sql.host;
  }

  /**
   * The host and port of a connection string as pg-connection-string reads them: a string that
   * starts with `/` is a socket folder; `socket:/folder` too; the `host` and `port` query
   * parameters win over the URL's; a URL without a host gives an empty one. `undefined` without a
   * string, or for one pg could not read either (it fails when the connection opens).
   */
  private _connectionOf(
    value: string | undefined,
  ): { host: string; port: string | undefined } | undefined {
    if (value === undefined || value === '') {
      return undefined;
    }
    if (value.startsWith('/')) {
      return { host: value.split(' ')[0] ?? '', port: undefined };
    }
    // pg reads a URL without a host (`postgres://user@/db`) through a stand-in host
    const own = this._urlOf(value);
    const url = own ?? this._urlOf(value.replace('@/', '@___DUMMY___/'));
    if (url === undefined) {
      return undefined;
    }
    if (url.protocol === 'socket:') {
      return { host: decodeURI(url.pathname), port: undefined };
    }
    const hostname = own === undefined ? '' : url.hostname.replace(/^\[(.+)\]$/, '$1');
    // an empty query parameter counts as missing, as in pg
    const host = url.searchParams.get('host') ?? '';
    const port = url.searchParams.get('port') ?? '';
    const urlPort = url.port === '' ? undefined : url.port;
    return {
      host: host === '' ? decodeURIComponent(hostname) : host,
      port: port === '' ? urlPort : port,
    };
  }

  /** A URL of a connection string, relative ones against `postgres://base` as pg reads them. */
  private _urlOf(value: string): URL | undefined {
    try {
      return new URL(value, 'postgres://base');
    } catch {
      return undefined;
    }
  }

  /**
   * The pool config: `.native(...)` with the options over it. Without them, a client opens within
   * 10 s, a statement runs at most 5 min (`statement_timeout`, `SQL_TIMEOUT_DEFAULTS`; `0` leaves
   * the server's setting) and TCP keepalive finds a peer that died while a client was idle.
   */
  private _configOf(sql: SqlPostgresOptions): PoolConfig {
    const own = this._library;
    const leyyo: PoolConfig = {
      host: this._hostOf(sql),
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.pool?.min === undefined ? {} : { min: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { max: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMillis: sql.pool.idleTimeoutMs }),
      ...(sql.connectTimeoutMs === undefined
        ? {}
        : { connectionTimeoutMillis: sql.connectTimeoutMs }),
      ...(sql.statementTimeoutMs === undefined
        ? {}
        : { statement_timeout: sql.statementTimeoutMs }),
      ...this._sslOf(sql),
    };
    const overridden = Object.keys(leyyo).filter(
      (k) => k !== 'ssl' && own[k as keyof PoolConfig] !== undefined,
    );
    if (overridden.length > 0) {
      log.warn('Options of .native(...) are overridden by the options', {
        connection: this.name,
        driver: this.tech,
        options: overridden,
      });
    }
    // The defaults go under `.native(...)`, which may set them itself.
    const defaults: PoolConfig = {
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
      connectionTimeoutMillis: SQL_TIMEOUT_DEFAULTS.connectMs,
      statement_timeout: SQL_TIMEOUT_DEFAULTS.statementMs,
    };
    const all: PoolConfig = { ...defaults, ...own, ...leyyo };
    // The server ends a statement at `statement_timeout`; one that fell silent (a frozen host, a
    // network that drops packets) ends nothing, and the client would wait and stay taken.
    const limit = Number(all.statement_timeout);
    this._silentAfterMs =
      limit > 0 && own.query_timeout === undefined
        ? Math.min(limit + SILENT_SERVER_MS, LONGEST_TIMER_MS)
        : undefined;
    return this._silentAfterMs === undefined ? all : { ...all, query_timeout: this._silentAfterMs };
  }
}
