import { finished } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { logger, transportPolicy, type TransportTls } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlQuotaError,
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
import type {
  ConnectionPool,
  Database,
  Options,
  QueryParams,
  QueryResult,
  Transaction,
} from 'node-firebird';
import type * as firebirdLibrary from 'node-firebird';
import { SqlFirebirdConfig, type SqlFirebirdOptions } from './config/firebird.config.ts';

/** The node-firebird library. */
type Firebird = typeof firebirdLibrary.default;

const log = logger.named('leyyo.sql.SqlFirebird');

/** The port of a Firebird server when the options give none. */
const DEFAULT_PORT = 3050;
/** The connections of the pool when the options give no `pool.max`, as pg's. */
const DEFAULT_POOL_MAX = 10;

/**
 * The login plugins a connection accepts unless `authPlugins` of `.native(...)` says otherwise:
 * SRP only. node-firebird also accepts `Legacy_Auth`, which sends the DES hash of the password
 * before any encryption, so a server that only pretends to be the database could ask for it.
 */
const SRP_AUTH_PLUGINS = ['Srp512', 'Srp384', 'Srp256', 'Srp'];

/** The `wireCrypt` values of node-firebird (`WIRE_CRYPT_DISABLE`, `_ENABLE`, `_REQUIRED`). */
const WIRE_CRYPT = { disabled: 0, enabled: 1, required: 2 } as const;

/**
 * How long a broken-off stream waits for its statement to be released before it discards the
 * connection. A healthy server answers in milliseconds; a peer silent this long has stalled, and a
 * fresh connection is cheaper than holding the reader's `return()` and the checkout.
 */
const STREAM_END_MS = 1_000;

/**
 * A statement that changes the schema, after its leading comments. `EXECUTE BLOCK` is left out: it
 * runs any PSQL.
 */
const SCHEMA_STATEMENT = /^(?:CREATE|RECREATE|ALTER|DROP|COMMENT\s+ON|GRANT|REVOKE)\b/i;

/** Comments in front of a statement: `-- ...` lines and `/* ... *\/` blocks. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/** How often a schema statement refused for a schema change at the same time is run again. */
const SCHEMA_RETRIES = 4;

/** The wait before the first of those tries; it doubles with each one. */
const SCHEMA_RETRY_MS = 20;

/**
 * The isolation levels as node-firebird names its transaction parameter blocks. Firebird never
 * reads uncommitted rows: read uncommitted runs as read committed (`rec_version`, the newest
 * committed version without waiting), the next stronger level, as the SQL standard allows.
 * Repeatable read is `SNAPSHOT`; serializable is `SNAPSHOT TABLE STABILITY`, which locks the
 * tables the transaction touches until it ends.
 */
const ISOLATION: Readonly<Record<SqlIsolation, keyof Firebird>> = {
  'read-uncommitted': 'ISOLATION_READ_UNCOMMITTED',
  'read-committed': 'ISOLATION_READ_COMMITTED',
  'repeatable-read': 'ISOLATION_REPEATABLE_READ',
  serializable: 'ISOLATION_SERIALIZABLE',
};

/**
 * The setup of `SqlFirebird`: `.configure(...)`, `.native(...)` with node-firebird's options
 * (`role`, `encoding`, `wireCryptPlugin`, `lowercase_keys`, ...), `.attach()`.
 */
export class SqlFirebirdSetup extends SqlSetup<
  SqlFirebird,
  SqlFirebirdOptions,
  SqlFirebirdOptions,
  Options
> {}

/**
 * The error codes of Firebird (`gdscode`, the first one of the status vector), as node-firebird's
 * `GDSCode` names them.
 */
const GDS_CODES: Readonly<Record<number, SqlErrorClass>> = {
  // UNIQUE_KEY_VIOLATION: a PRIMARY KEY or UNIQUE constraint; NO_DUP: a unique index
  335544665: SqlDuplicateError,
  335544349: SqlDuplicateError,
  // FOREIGN_KEY, CHECK_CONSTRAINT, NOT_VALID (a NOT NULL column, a domain check), NOT_VALID_FOR,
  // NOT_VALID_FOR_VAR, INTEG_FAIL (cancelled by a trigger to keep integrity)
  335544466: SqlIntegrityError,
  335544558: SqlIntegrityError,
  335544347: SqlIntegrityError,
  335544880: SqlIntegrityError,
  335544879: SqlIntegrityError,
  335544342: SqlIntegrityError,
  // DEADLOCK (also the first code of an update conflict), UPDATE_CONFLICT, READ_CONFLICT,
  // LOCK_CONFLICT, LOCK_TIMEOUT (a lock wait that ran out, as MySQL's ER_LOCK_WAIT_TIMEOUT)
  335544336: SqlDeadlockError,
  335544451: SqlDeadlockError,
  335545096: SqlDeadlockError,
  335544345: SqlDeadlockError,
  335544510: SqlDeadlockError,
  // RELNOTDEF (`STALE_SCHEMA`): the next try gets another connection
  335544395: SqlDeadlockError,
  // EXCEPT, EXCEPT2: an EXCEPTION raised by PSQL
  335544517: SqlRaisedError,
  335544848: SqlRaisedError,
  // LOGIN, LOGIN_ERROR
  335544472: SqlAuthenticationError,
  335545106: SqlAuthenticationError,
  // CANCELLED (a statement timeout or a cancel), CFG_STMT_TIMEOUT, ATT_STMT_TIMEOUT,
  // REQ_STMT_TIMEOUT
  335544794: SqlTimeoutError,
  335545127: SqlTimeoutError,
  335545128: SqlTimeoutError,
  335545129: SqlTimeoutError,
  // NETWORK_ERROR, NET_READ_ERR, NET_WRITE_ERR, CONN_LOST, LOST_DB_CONNECTION, CONNECT_REJECT,
  // SHUTDOWN, SHUTINPROG, ATT_SHUTDOWN, ATT_SHUT_KILLED, ATT_SHUT_IDLE, ATT_SHUT_DB_DOWN,
  // ATT_SHUT_ENGINE
  335544721: SqlUnavailableError,
  335544726: SqlUnavailableError,
  335544727: SqlUnavailableError,
  335544648: SqlUnavailableError,
  335544741: SqlUnavailableError,
  335544421: SqlUnavailableError,
  335544528: SqlUnavailableError,
  335544506: SqlUnavailableError,
  335544856: SqlUnavailableError,
  335545130: SqlUnavailableError,
  335545131: SqlUnavailableError,
  335545132: SqlUnavailableError,
  335545133: SqlUnavailableError,
  // VIRMEMEXH (out of memory), TOO_MANY_HANDLES: the server is busy, not down
  335544430: SqlQuotaError,
  335544761: SqlQuotaError,
  // DSQL_ERROR (syntax, unknown table or column, string truncation of a parameter), ARITH_EXCEPT,
  // CONVERT_ERROR, STRING_TRUNCATION, NO_META_UPDATE (DDL that failed: a table that does not
  // exist), READ_ONLY_TRANS (a write in a read-only transaction), NO_PRIV
  335544569: SqlQueryError,
  335544321: SqlQueryError,
  335544334: SqlQueryError,
  335544914: SqlQueryError,
  335544351: SqlQueryError,
  335544361: SqlQueryError,
  335544352: SqlQueryError,
};

/**
 * The codes whose statement may have been done anyway: the connection broke while it ran
 * (NET_READ_ERR, NET_WRITE_ERR, NETWORK_ERROR, CONN_LOST, LOST_DB_CONNECTION, and the attachment
 * shut down under it: ATT_SHUTDOWN, ATT_SHUT_KILLED, ATT_SHUT_IDLE, ATT_SHUT_DB_DOWN,
 * ATT_SHUT_ENGINE).
 */
const AMBIGUOUS_GDS_CODES: ReadonlySet<number> = new Set([
  335544726, 335544727, 335544721, 335544648, 335544741, 335544856, 335545130, 335545131, 335545132,
  335545133,
]);

/**
 * RELNOTDEF ("table id 7529 is not defined"): the connection keeps what it read of a table while
 * another transaction made it, and says so for good; only a new connection reads it anew.
 */
const STALE_SCHEMA = 335544395;

/** The codes of node-firebird's pool. */
const CODES: Readonly<Record<string, SqlErrorClass>> = {
  // no connection of the pool got free within `queueTimeoutMillis`: the pool is busy, not down
  FIREBIRD_QUEUE_TIMEOUT: SqlTimeoutError,
};

/** Messages of node-firebird for a connection that broke, closed or could not be made. */
const CONNECTION_MESSAGES = [
  /^Connection is closed/i,
  /^Connection timeout after/i,
  /^Pool (?:has been|is being) destroyed/i,
];

/** The columns of a taken key: `Problematic key value is ("ORG_ID" = 1, "EMAIL" = 'a@b.c')`. */
const KEY_VALUE = /Problematic key value is \((.*)\)/s;
/** A column of the key value, `"NAME" = `, then its value. */
const KEY_COLUMN = /^\s*"((?:[^"]|"")+)"\s*=\s*/;
/** A value of the key: a quoted string (`''` inside), or anything up to the next `, "`. */
const KEY_VALUE_ITEM = /^(?:'(?:[^']|'')*'|[^,]*?)(?=\s*,\s*"|\s*$)/s;
/** The message of an EXCEPTION: `Exception 1, NAME, the message, At block line: 1, col: 24`. */
const RAISED =
  /^Exception \d+, [^,]+, ([\s\S]*?)(?:, At (?:block|procedure|trigger|function|package)\b[\s\S]*)?$/;

/**
 * A Firebird database through a node-firebird pool, on the wire protocol in pure JavaScript (no
 * client library on the machine): `SqlFirebird.create().configure(SQL_FIREBIRD_CONFIG).attach()`
 * reads `SQL_FIREBIRD_*`, `.configure({ host, database, user, password })` takes the options.
 * Parameters are `?` (an array) or `:name` (an object). A transaction runs on one connection of the
 * pool; a stream reads through a cursor a few rows at a time. Firebird 4 or later.
 */
export class SqlFirebird extends SqlBase<ConnectionPool, SqlFirebirdOptions> {
  private readonly _library: Options;
  private _timeoutMs = 0;

  /** The setup of a Firebird database. */
  static create(name?: string): SqlFirebirdSetup {
    return new SqlFirebirdSetup(
      name,
      (settings, n, library) => new SqlFirebird(n, settings, library),
      SqlFirebirdConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlFirebirdOptions, SqlFirebirdOptions>,
    library: Options | undefined,
  ) {
    super('firebird', name, settings, library);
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
  protected override toOptions(values: SqlFirebirdOptions): SqlFirebirdOptions {
    this._checkTransport(values);
    return values;
  }

  /** Firebird selects from `RDB$DATABASE`, its table of one row. */
  protected override readonly pingSql: string = 'SELECT 1 FROM RDB$DATABASE';

  protected override readonly ambiguousCodes: ReadonlySet<string> = new Set([
    'ECONNRESET',
    'EPIPE',
  ]);

  protected override readonly canAbortOpen = true;

  protected async open(options: SqlFirebirdOptions, signal?: AbortSignal): Promise<ConnectionPool> {
    signal?.throwIfAborted();
    // 5 min by default, a ceiling; `0` turns it off (Firebird 4 and later stop the statement).
    this._timeoutMs = options.statementTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.statementMs;
    // Loaded on the first open: an application whose connection never opens never loads it.
    const firebird = await this._load();
    signal?.throwIfAborted();
    const pool = firebird.pool(options.pool?.max ?? DEFAULT_POOL_MAX, this._poolOptionsOf(options));
    // A background failure of the pool (an idle connection that broke) is logged; the next
    // checkout replaces the connection. Without a listener the pool keeps it to itself.
    pool.on('error', (e) => {
      log.warn('A Firebird connection of the pool failed', this.mapError(e, 'connection'));
    });
    const destroy = (): void => {
      void pool.destroyAsync().catch(() => undefined);
    };
    signal?.addEventListener('abort', destroy, { once: true });
    try {
      const db = await pool.getAsync();
      try {
        await db.queryAsync(this.pingSql);
      } finally {
        db.detach();
      }
      signal?.throwIfAborted();
    } catch (e) {
      await pool.destroyAsync().catch(() => undefined);
      if (signal?.aborted) {
        throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' });
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', destroy);
    }
    return pool;
  }

  protected async shut(native: ConnectionPool): Promise<void> {
    await native.destroyAsync();
  }

  /**
   * One statement on a connection of the pool, committed on its own (`_alone`). A schema statement
   * that Firebird refused because another transaction changes the schema at the same time is run
   * again, at most `SCHEMA_RETRIES` times after short waits: Firebird never waits for a change of
   * its system tables, whatever the tables of the two statements (two `CREATE TABLE` of different
   * tables clash), and the refused statement changed nothing.
   */
  protected async run<R>(
    native: ConnectionPool,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const isSchema = SCHEMA_STATEMENT.test(sql.replace(LEADING_COMMENTS, ''));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._alone<R>(native, sql, params);
      } catch (e) {
        if (!isSchema || attempt >= SCHEMA_RETRIES || this.errorClassOf(e) !== SqlDeadlockError) {
          throw e;
        }
        // 20, 40, 80, 160 ms, each spread over its second half, so two losers do not meet again.
        const delayMs = SCHEMA_RETRY_MS * 2 ** attempt;
        await new Promise((resolve) => {
          setTimeout(resolve, Math.round(delayMs * (0.5 + Math.random() / 2)));
        });
      }
    }
  }

  /**
   * One statement in a transaction of its own, on a connection of the pool. node-firebird's own
   * `query` of a connection leaves that transaction open when its commit fails (a schema change
   * is checked at the commit), and the connection would go back to the pool with it; here a failed
   * statement or commit is rolled back, and a connection whose rollback failed is dropped.
   */
  private async _alone<R>(
    native: ConnectionPool,
    sql: string,
    params: SqlParams | undefined,
  ): Promise<SqlResult<R>> {
    const db = await native.getAsync();
    let tx: Transaction;
    try {
      tx = await db.transactionAsync();
    } catch (e) {
      db.detach();
      throw e;
    }
    let result: SqlResult<R>;
    try {
      result = await this._query<R>(tx, sql, params);
      await tx.commitAsync();
    } catch (e) {
      try {
        await tx.rollbackAsync();
      } catch {
        // The statement's error is what the caller hears; the connection is not used again.
        this._discard(db);
        throw e;
      }
      if (this._isStale(e)) {
        this._discard(db);
      } else {
        db.detach();
      }
      throw e;
    }
    db.detach();
    return result;
  }

  /**
   * node-firebird's `Transaction` of the open transaction of this connection, or `undefined`
   * outside one: its `query`, `execute` and `sequentially` run in the transaction.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). Never call its `commit`, `rollback`, `commitRetaining` or
   * `rollbackRetaining`.
   */
  override activeNative(candidate?: object): Transaction | undefined {
    return super.activeNative(candidate) as Transaction | undefined;
  }

  protected override poolMaxOf(): number {
    return this.$leyyo.options().pool?.max ?? DEFAULT_POOL_MAX;
  }

  /**
   * A transaction on one connection of the pool, with the isolation level of the options (see
   * `ISOLATION`) and Firebird's `READ ONLY` for a read-only one. A batch goes through Firebird's
   * batch API (Firebird 4), a stream through a cursor of the transaction.
   */
  protected override async begin(
    native: ConnectionPool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const firebird = await this._load();
    const db = await native.getAsync();
    let tx: Transaction;
    try {
      tx = await db.transactionAsync({
        ...(options.isolation === undefined
          ? {}
          : { isolation: firebird[ISOLATION[options.isolation]] as number[] }),
        readOnly: options.isReadOnly === true,
      });
    } catch (e) {
      db.detach();
      throw e;
    }
    let isReleased = false;
    let isStale = false;
    const release = (isBroken = false): void => {
      if (!isReleased) {
        isReleased = true;
        if (isBroken || isStale) {
          this._discard(db);
        } else {
          db.detach();
        }
      }
    };
    const watched = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work;
      } catch (e) {
        isStale ||= this._isStale(e);
        throw e;
      }
    };
    return {
      native: tx,
      run: (sql, params) => watched(this._query(tx, sql, params)),
      stream: (sql, params) =>
        this._rows(tx, sql, params, {
          isStalled: false,
          set isStale(value: boolean) {
            isStale ||= value;
          },
        }),
      batch: (sql, paramSets) => watched(this._batch(tx, sql, paramSets)),
      commit: async () => {
        await watched(tx.commitAsync());
        release();
      },
      rollback: async () => {
        try {
          await tx.rollbackAsync();
        } catch (e) {
          // A connection whose rollback failed is not given to another caller.
          release(true);
          throw e;
        }
        release();
      },
    };
  }

  /**
   * The rows as they come, on a connection of its own, in a transaction node-firebird opens for
   * the statement; breaking off releases the statement and gives the connection back.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: ConnectionPool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const db = await native.getAsync();
    // Written by `_rows` when the statement was not released in time.
    const cleanup = { isStalled: false, isStale: false };
    try {
      yield* this._rows<R>(db, sql, params, cleanup);
    } finally {
      if (cleanup.isStalled || cleanup.isStale) {
        this._discard(db);
      } else {
        // Waits for the statement node-firebird still runs (the release of a broken-off cursor).
        db.detach();
      }
    }
  }

  /**
   * The rows of a statement on a connection or a transaction, as they come
   * (`queryStream`, which fetches the next rows when the reader took the last ones); broken off,
   * the stream is destroyed and its statement released, waited for at most `STREAM_END_MS`.
   * @yields {R} Each row.
   */
  private async *_rows<R>(
    target: Database | Transaction,
    sql: string,
    params: SqlParams | undefined,
    cleanup: { isStalled: boolean; isStale: boolean },
  ): AsyncGenerator<R> {
    const stream: Readable = target.queryStream(sql, this._paramsOf(params), {
      ...this._queryOptionsOf(params),
    });
    let hasFailed = false;
    try {
      for await (const row of stream.iterator({ destroyOnReturn: false })) {
        yield row as R;
      }
    } catch (e) {
      hasFailed = true;
      cleanup.isStale = this._isStale(e);
      throw e;
    } finally {
      const closed = finished(stream, { cleanup: true });
      stream.destroy();
      if (!(await this.settlesWithin(closed, STREAM_END_MS))) {
        cleanup.isStalled = true;
      } else {
        await closed.catch((e: unknown) => {
          // A deliberate early destroy ends the stream without its 'end' event.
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
   * One statement for many parameter sets through Firebird's batch API (Firebird 4), stopped at
   * the first set that fails, whose error is thrown: the transaction is rolled back then, so the
   * batch is all or none.
   * @returns The rows the sets changed together.
   */
  private async _batch(
    tx: Transaction,
    sql: string,
    paramSets: readonly SqlParams[],
  ): Promise<number> {
    let statement = sql;
    let rows: unknown[][];
    if (paramSets.every((i) => Array.isArray(i))) {
      rows = paramSets.map((i) => [...(i as readonly unknown[])]);
    } else {
      // The batch API binds by position only: the names go through node-firebird's own rewrite.
      const named = await import('node-firebird/lib/named-params.js');
      const parsed = named.parseNamedPlaceholders(sql);
      statement = parsed.sql;
      rows = paramSets.map((i) =>
        Array.isArray(i)
          ? [...(i as readonly unknown[])]
          : (named.bindNamedParams(parsed.names ?? [], i as Record<string, unknown>) as unknown[]),
      );
    }
    const result = await tx.executeBatchAsync(statement, rows, { multiError: false });
    if (!result.success) {
      throw (
        result.errors[0]?.error ??
        new SqlDatabaseError({
          connection: this.name,
          driver: this.tech,
          op: 'batch',
          record: result.errorRecordNumbers[0],
        })
      );
    }
    return result.updateCounts.reduce((sum, i) => sum + Math.max(i, 0), 0);
  }

  /**
   * One statement on a connection (committed on its own) or in a transaction. A statement that
   * returns one row (`INSERT ... RETURNING`, `EXECUTE PROCEDURE`) gives it as the one row of
   * `rows`. Firebird tells no id of an inserted row without `RETURNING`, so `insertId` is never
   * set.
   */
  private async _query<R>(
    target: Database | Transaction,
    sql: string,
    params: SqlParams | undefined,
  ): Promise<SqlResult<R>> {
    const result: QueryResult<R> = await target.queryAsync<R>(sql, this._paramsOf(params), {
      ...this._queryOptionsOf(params),
      withMeta: true,
    });
    const rows =
      result.rows === undefined ? [] : Array.isArray(result.rows) ? result.rows : [result.rows];
    // A select has no record counts: its affectedRows is the rows it read.
    return { rows, affected: result.recordCounts === undefined ? 0 : result.affectedRows };
  }

  /** The parameters as node-firebird takes them: an array, or an object of `:name` values. */
  private _paramsOf(params: SqlParams | undefined): QueryParams {
    if (params === undefined) {
      return [];
    }
    return Array.isArray(params)
      ? [...(params as readonly unknown[])]
      : { ...(params as Readonly<Record<string, unknown>>) };
  }

  /**
   * The options of a statement: its timeout, and `:name` placeholders only for an object of
   * parameters (so the `:variable` of an `EXECUTE BLOCK` run with an array stays as it is).
   */
  private _queryOptionsOf(params: SqlParams | undefined): {
    timeout?: number;
    namedPlaceholders: boolean;
  } {
    return {
      ...(this._timeoutMs > 0 ? { timeout: this._timeoutMs } : {}),
      namedPlaceholders: params !== undefined && !Array.isArray(params),
    };
  }

  /** Whether the connection knows an outdated schema and is no use any more (`STALE_SCHEMA`). */
  private _isStale(e: unknown): boolean {
    return this.fieldOf(e, 'gdscode') === STALE_SCHEMA;
  }

  /**
   * Drops a connection instead of giving it back: its rollback failed, it stalled or it is stale. node-firebird
   * has no public way to discard a pooled connection, so its socket is destroyed and it is marked
   * unpooled; the pool forgets it at its detach and opens another one on demand.
   */
  private _discard(db: Database): void {
    const connection = (
      db as unknown as {
        connection?: { _pooled?: boolean; _socket?: { destroy(): void } | undefined };
      }
    ).connection;
    if (connection !== undefined) {
      connection._pooled = false;
      connection._socket?.destroy();
    }
    // A connection whose socket is gone may fail its detach; it is forgotten all the same.
    void db.detachAsync(true).catch(() => undefined);
  }

  /** node-firebird, loaded on the first open. */
  private async _load(): Promise<Firebird> {
    return (await import('node-firebird')).default;
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const gds = this.fieldOf(e, 'gdscode');
    if (typeof gds === 'number') {
      return GDS_CODES[gds];
    }
    const code = this.fieldOf(e, 'code');
    const byCode = typeof code === 'string' ? CODES[code] : undefined;
    if (byCode !== undefined) {
      return byCode;
    }
    if (this.isNetworkCode(code)) {
      return SqlUnavailableError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  /** A broken connection (its Firebird code or its socket's) leaves the statement's result unknown. */
  protected override isAmbiguous(e: unknown): boolean {
    const gds = this.fieldOf(e, 'gdscode');
    return (typeof gds === 'number' && AMBIGUOUS_GDS_CODES.has(gds)) || super.isAmbiguous(e);
  }

  /** The constraint of a failed key or check: the first parameter of its code. */
  protected override constraintOf(e: unknown): string | undefined {
    if (!this.isConstraintFailure(e) || this.fieldOf(e, 'gdscode') === 335544347) {
      return undefined;
    }
    const first = this._gdsParamsOf(e)[0];
    return typeof first === 'string' && first !== '' ? first : undefined;
  }

  /** The table of a taken key: the second parameter of its code, as the code writes it. */
  protected override tableOf(e: unknown): string | undefined {
    const table = this._gdsParamsOf(e)[1];
    return typeof table === 'string' && table !== '' ? this._lowerOf(table) : undefined;
  }

  /**
   * The columns of a taken key, from `Problematic key value is ("NAME" = ...)` of the message
   * (never their values).
   */
  protected override fieldsOf(e: unknown): readonly string[] | undefined {
    const pairs = e instanceof Error ? KEY_VALUE.exec(e.message)?.[1] : undefined;
    if (pairs === undefined) {
      return undefined;
    }
    const names: string[] = [];
    let rest = pairs;
    while (rest.length > 0) {
      const column = KEY_COLUMN.exec(rest);
      if (column === null) {
        return undefined;
      }
      names.push(this._lowerOf(column[1]?.replaceAll('""', '"') ?? ''));
      rest = rest.slice(column[0].length);
      const value = KEY_VALUE_ITEM.exec(rest);
      if (value === null) {
        return undefined;
      }
      rest = rest.slice(value[0].length).replace(/^\s*,\s*/, '');
    }
    return names.length === 0 ? undefined : names;
  }

  /** The message of an `EXCEPTION`, without its code, its name and the line it was raised at. */
  protected override raisedMessageOf(e: unknown): string | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    return RAISED.exec(e.message)?.[1] ?? e.message;
  }

  /** The parameters of the first code of the error (a constraint, a table, ...). */
  private _gdsParamsOf(e: unknown): readonly unknown[] {
    const params = this.fieldOf(e, 'gdsparams');
    return Array.isArray(params) ? params : [];
  }

  /**
   * A name Firebird wrote in capitals because it was created unquoted (`EMAIL`), as the code writes
   * it (`email`); a quoted name in mixed case stays as it is.
   */
  private _lowerOf(name: string): string {
    return name === name.toUpperCase() ? name.toLowerCase() : name;
  }

  /**
   * The wire encryption node-firebird uses: `ssl` decides (`true` required, `false` off); without
   * it, `wireCrypt` of `.native(...)`, else required off loopback and taken when offered on it.
   */
  private _wireCryptOf(sql: SqlFirebirdOptions): number {
    if (sql.ssl !== undefined) {
      return sql.ssl ? WIRE_CRYPT.required : WIRE_CRYPT.disabled;
    }
    if (this._library.wireCrypt !== undefined) {
      return this._library.wireCrypt;
    }
    return this._isLoopback(sql) ? WIRE_CRYPT.enabled : WIRE_CRYPT.required;
  }

  /** Whether the server is on this machine: a loopback host, or a Unix socket of `.native(...)`. */
  private _isLoopback(sql: SqlFirebirdOptions): boolean {
    return this._library.socketPath !== undefined || transportPolicy.isLoopback(sql.host);
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660). Firebird has no
   * TLS: its wire encryption is keyed by the login (SRP) and no certificate tells the server, so a
   * required encryption is `unverified`, an offered one `opportunistic`, none `none`. Off loopback
   * every Firebird connection therefore needs an exception (`insecure`) or a trusted network.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(sql: SqlFirebirdOptions): void {
    const wireCrypt = this._wireCryptOf(sql);
    const tls: TransportTls =
      wireCrypt === WIRE_CRYPT.required
        ? 'unverified'
        : wireCrypt === WIRE_CRYPT.enabled
          ? 'opportunistic'
          : 'none';
    const socket = this._library.socketPath;
    const host = sql.host === '' ? 'localhost' : sql.host;
    transportPolicy.check({
      kind: 'firebird',
      name: this.name,
      address:
        socket ?? `${host.includes(':') ? `[${host}]` : host}:${String(sql.port ?? DEFAULT_PORT)}`,
      tls,
      hasCredentials: sql.password !== undefined || this._library.password !== undefined,
      insecure: sql.insecure,
      setting:
        'SQL_FIREBIRD_INSECURE_REASON (Firebird has no TLS: its wire encryption, SQL_FIREBIRD_SSL, is not verified by a certificate), or TRANSPORT_TRUSTED_HOSTS',
    });
  }

  /**
   * The options of the pool: `.native(...)` with the options over them. Without them, a connection
   * opens within 10 s, a caller waits at most 10 s for a free one (`queueTimeoutMillis`,
   * `SQL_TIMEOUT_DEFAULTS.acquireMs`; node-firebird waits forever by default), the database's text
   * is UTF-8, and the column names of a row stay as Firebird gives them (upper case unless
   * quoted), and the login is SRP only (`SRP_AUTH_PLUGINS`). The host, port, database, user and
   * password are always given, so node-firebird never
   * falls back to `FIREBIRD_HOST`, `ISC_USER` and the like of the process.
   */
  private _poolOptionsOf(sql: SqlFirebirdOptions): Options {
    const own = this._library;
    const connectMs = sql.connectTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.connectMs;
    const acquireMs = sql.pool?.acquireTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.acquireMs;
    const leyyo: Options = {
      host: sql.host === '' ? 'localhost' : sql.host,
      port: sql.port ?? DEFAULT_PORT,
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      ...(sql.pool?.min === undefined ? {} : { min: sql.pool.min }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMillis: sql.pool.idleTimeoutMs }),
      ...(sql.connectTimeoutMs === undefined ? {} : { connectTimeout: connectMs }),
      ...(sql.pool?.acquireTimeoutMs === undefined ? {} : { queueTimeoutMillis: acquireMs }),
      ...(sql.ssl === undefined ? {} : { wireCrypt: this._wireCryptOf(sql) }),
    };
    const overridden = Object.keys(leyyo).filter(
      (k) => own[k as keyof Options] !== undefined && k !== 'wireCrypt',
    );
    if (overridden.length > 0) {
      log.warn('Options of .native(...) are overridden by the options', {
        connection: this.name,
        driver: this.tech,
        options: overridden,
      });
    }
    // The defaults go under `.native(...)`, which may set them itself.
    const defaults: Options = {
      connectTimeout: connectMs,
      queueTimeoutMillis: acquireMs,
      wireCrypt: this._wireCryptOf(sql),
      authPlugins: SRP_AUTH_PLUGINS,
      encoding: 'UTF8',
      lowercase_keys: false,
    };
    return { ...defaults, ...own, ...leyyo };
  }
}
