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
    signal?.addEventListener('abort', discard, { once: true });
    try {
      client = await pool.connect();
      signal?.throwIfAborted();
      await client.query('SELECT 1');
      signal?.throwIfAborted();
      client.release();
    } catch (e) {
      discard();
      await pool.end().catch(() => undefined);
      if (signal?.aborted) {
        throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' });
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', discard);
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
    return this.acquireWithin(native.connect(), this._acquireTimeoutMs, (client) => {
      client.release();
    });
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
    let isReleased = false;
    const release = (e?: unknown): void => {
      if (!isReleased) {
        isReleased = true;
        client.release(e === undefined ? undefined : e instanceof Error ? e : true);
      }
    };
    return {
      native: client,
      run: (sql, params) => this._query(client, sql, params),
      stream: (sql, params) => this._cursor(client, sql, params),
      commit: async () => {
        const answer = await client.query('COMMIT');
        if (answer.command === 'ROLLBACK') {
          // An aborted transaction (a statement of it failed) answers COMMIT with ROLLBACK.
          throw this._rolledBack();
        }
        release();
      },
      rollback: async () => {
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
    try {
      await client.query('BEGIN');
      // COMMIT closes the cursor; a broken-off stream's ROLLBACK does.
      yield* this._cursor<R>(client, sql, params, false);
      const answer = await client.query('COMMIT');
      isEnded = true;
      if (answer.command === 'ROLLBACK') {
        throw this._rolledBack();
      }
    } finally {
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
   * The rows of a statement through a cursor of the transaction the client is in.
   * @yields {R} Each row.
   */
  private async *_cursor<R>(
    client: PoolClient,
    sql: string,
    params?: SqlParams,
    closeOnExit = true,
  ): AsyncGenerator<R> {
    const name = `leyyo_cursor_${String(++this._cursors)}`;
    await this._query(client, `DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`, params);
    try {
      for (;;) {
        const { rows } = await client.query(`FETCH ${String(CURSOR_ROWS)} FROM ${name}`);
        yield* rows as R[];
        if (rows.length < CURSOR_ROWS) {
          return;
        }
      }
    } finally {
      if (closeOnExit) {
        await client.query(`CLOSE ${name}`).catch(() => undefined);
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
    const result = await (params === undefined
      ? target.query(sql)
      : target.query(sql, [...params]));
    const isRead = result.command === 'SELECT';
    return { rows: result.rows as R[], affected: isRead ? 0 : (result.rowCount ?? 0) };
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
    if (e instanceof Error && POOL_TIMEOUT_MESSAGE.test(e.message)) {
      // the pool is busy, not the server down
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
      connectionTimeoutMillis: SQL_TIMEOUT_DEFAULTS.connectMs,
      statement_timeout: SQL_TIMEOUT_DEFAULTS.statementMs,
    };
    return { ...defaults, ...own, ...leyyo };
  }
}
