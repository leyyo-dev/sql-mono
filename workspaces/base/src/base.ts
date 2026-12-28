import {
  BaseError,
  config,
  type Connection,
  type ConnectionDirection,
  connections,
  DeveloperError,
  logger,
  networkErrors,
  sourceHookTool,
  sourceSettings,
  type HookSet,
  type SourceSettings,
} from '@leyyo/core';
import { retryTool, type RetryOptions } from '@leyyo/util-retry';
import type { SqlErrorClass } from './errors.ts';
import { SqlDatabaseError } from './errors/sql-database.error.ts';
import { SqlDeadlockError } from './errors/sql-deadlock.error.ts';
import { SqlDuplicateError } from './errors/sql-duplicate.error.ts';
import { SqlIntegrityError } from './errors/sql-integrity.error.ts';
import { SqlRaisedError } from './errors/sql-raised.error.ts';
import { SqlTimeoutError } from './errors/sql-timeout.error.ts';
import { SqlUnavailableError } from './errors/sql-unavailable.error.ts';
import { SqlConfig } from './config/sql.config.ts';
import { SQL_TIMEOUT_DEFAULTS } from './timeouts.ts';
import { sqlLimits } from './limits.ts';
import type { SqlConnectionScope } from './sql-connection-scope.ts';
import type { SqlIsolation } from './sql-isolation.ts';
import { sqlTransactionScope } from './sql-transaction-scope.ts';
import { TransactionSlots } from './transaction-slots.ts';
import { sqlHooks, type SqlHook } from './hooks.ts';
import { sqlMetrics } from './metrics.ts';
import { sqlStatementLog, type SqlStatement } from './statement-log.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('SqlBase'));

/**
 * The isolation levels as the SQL standard writes them (`SET TRANSACTION ISOLATION LEVEL ...`);
 * a driver whose database writes them otherwise keeps its own map.
 */
export const SQL_ISOLATION_LEVELS: Readonly<Record<SqlIsolation, string>> = {
  'read-uncommitted': 'READ UNCOMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
};

/**
 * The parameters of a statement, written as the database writes them: an array for positional
 * ones (`$1`, `?`), an object for named ones (`@name`, `:name`).
 */
export type SqlParams = readonly unknown[] | Readonly<Record<string, unknown>>;

/**
 * The fields of the unique constraints and indexes of a connection, declared with `.uniques(...)`
 * of its setup: the name of a constraint or index (`uq_users_email`), or the table and the name
 * (`users.PRIMARY`), to the fields it keeps unique (`['email']`). Names are compared without
 * regard to case. A taken key whose constraint is declared names these fields in
 * `SqlDuplicateError`, over what the database tells.
 */
export type SqlUniques = Readonly<Record<string, readonly string[]>>;

/** What `execute` gives back, the same for every driver. */
export interface SqlResult<R = Record<string, unknown>> {
  /** The rows as the library gives them; empty for a statement that returns none. */
  readonly rows: R[];
  /** The rows inserted, updated or deleted; `0` for a select. */
  readonly affected: number;
  /**
   * The id the database made for the inserted row, where the driver tells it: MySQL's `insertId`
   * (an `AUTO_INCREMENT` column), SQLite's `lastInsertRowid`, and on Oracle the one out bind of
   * `INSERT ... RETURNING id INTO :id`. PostgreSQL, SQL Server and SQLite give the id as a row
   * instead (`RETURNING`, `OUTPUT INSERTED`); missing elsewhere and for a statement that inserted
   * nothing.
   */
  readonly insertId?: number | bigint | string;
}

/** What runs statements: a connection, or a transaction of one. */
export interface SqlExecutor {
  /**
   * Runs one statement with its parameters.
   * @throws {SqlUnavailableError} and the other error classes, mapped from the library's error.
   */
  execute<R = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<SqlResult<R>>;
  /**
   * The rows of a select as they come, for a result too large to hold at once; breaking off the
   * loop ends the statement.
   * @throws {SqlUnavailableError} and the other error classes, while reading too.
   */
  stream<R = Record<string, unknown>>(sql: string, params?: SqlParams): AsyncIterable<R>;
  /**
   * One statement run for many parameter sets (the rows of a large insert), all or none: in a
   * transaction of its own on a connection, in the transaction it runs in otherwise.
   * @returns The rows the sets affected together.
   * @throws {SqlUnavailableError} and the other error classes, mapped from the library's error.
   */
  batch(sql: string, paramSets: readonly SqlParams[]): Promise<{ readonly affected: number }>;
}

/** A transaction: its statements are committed together, or rolled back together. */
export interface SqlTransaction extends SqlExecutor {
  /**
   * Runs `work` once the transaction committed, in the order given; never after a rollback. Work
   * of a transaction that joined an open one runs after the commit of that one. A throw of the work
   * is logged and stops neither the commit nor the other work. For what must happen only when the
   * data is kept: a memory outbox of `@leyyo/outbox`, a local cache to clear.
   */
  afterCommit(work: () => void): void;
}

/** Options of `transaction`. */
export interface SqlTransactionOptions {
  /** The isolation level; the database's default without it. */
  readonly isolation?: SqlIsolation;
  /** A transaction that only reads; the database refuses its writes. */
  readonly isReadOnly?: boolean;
  /**
   * How many times the whole work runs again when the database aborts it for a conflict with
   * another transaction (`SqlDeadlockError`: a deadlock, a serialization failure); `0` without it,
   * for every driver, also those of the distributed databases of leyyo/newsql-mono. The work must
   * then do no more than its statements, since it may run more than once.
   */
  readonly retries?: number;
  /**
   * Ends the waits between the runs after a conflict: the tries stop and the last
   * `SqlDeadlockError` is thrown; a signal aborted before the first run throws its `reason`. A
   * run that has started is never cut.
   */
  readonly signal?: AbortSignal | undefined;
}

/**
 * The waits between the runs of a transaction after a conflict: 50, 100, 200 ... ms, at most 1 s,
 * each spread by ±20 % so that transactions that failed together do not run again together.
 */
const TRANSACTION_RETRY: Omit<RetryOptions, 'times'> = {
  delayMs: 50,
  maxDelayMs: 1000,
  isBackoff: true,
  jitter: 0.2,
};

/**
 * A transaction as a driver runs it.
 * @internal
 */
export interface SqlNativeTransaction {
  /** Runs one statement in the transaction. */
  run<R>(sql: string, params?: SqlParams): Promise<SqlResult<R>>;
  /** The rows of a select as they come; read whole through `run` without it. */
  stream?<R>(sql: string, params?: SqlParams): AsyncIterable<R>;
  /** One statement for many parameter sets; `run` for each set without it. */
  batch?(sql: string, paramSets: readonly SqlParams[]): Promise<number>;
  /**
   * The client of the library the transaction runs on (a pooled client, a connection, the
   * library's own transaction object): what `activeNative()` gives while it is open. A driver
   * whose transaction holds none leaves it out, and `activeNative()` is then a developer error.
   */
  readonly native?: object;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * How a statement ended, for `_ended`: the answer (its rows or the rows a stream read, the rows it
 * changed), or what it failed with; `sets` for a batch.
 */
type SqlStatementEnd =
  | {
      readonly rows?: readonly unknown[] | number;
      readonly affected?: number;
      readonly sets?: number;
    }
  | { readonly error: unknown; readonly sets?: number };

/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly SqlConnectionScope[] = Object.freeze(['process']);

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The name of a connection created without one. */
export const SQL_DEFAULT_NAME = 'main';

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type SqlSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`), e.g. `@leyyo/sql-knex` to
 * share an attached connection.
 * @internal
 */
export interface SqlBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `SQL_EAGER`, else its own `eager`, else the driver's
   * default (`defaultEager`, `eagerOf`). Reads its options (after the config load).
   */
  isEager(): boolean;
  /**
   * Gives the connection the hooks of its own (`.hook(...)` of its setup); its setup calls it
   * before the connection opens.
   */
  setHooks(own: HookSet<SqlHook>): void;
  /**
   * Gives the connection the fields of its unique constraints (`.uniques(...)` of its setup); its
   * setup calls it before the connection opens.
   */
  setUniques(uniques: SqlUniques): void;
  /**
   * How long a statement may run: `statementTimeoutMs` of the options,
   * `SQL_TIMEOUT_DEFAULTS.statementMs` without it; `0` when it is turned off. A layer that runs
   * statements on the connection's pool itself (a knex, a Kysely) bounds them with it.
   */
  statementTimeoutMs(): number;
  /**
   * Waits for a connection of the pool at most `pool.acquireTimeoutMs` of the options
   * (`SQL_TIMEOUT_DEFAULTS.acquireMs` without it, `0`: as long as it takes); a connection that
   * comes after the wait gave up goes back at once with `giveBack`. For a layer that takes
   * connections of the connection's pool itself.
   * @throws {SqlTimeoutError} when no connection was free in time.
   */
  acquire<T>(acquiring: Promise<T>, giveBack: (connection: T) => void): Promise<T>;
}

/**
 * A named connection to a SQL database, usually a pool. Drivers extend it with the type of their
 * library's client (`N`), their options interface (`O`) and their config interface (`C`, the
 * options by default); `SqlHost` opens it at bootstrap when it is eager, else its first statement
 * does, and the lifecycle closes it at shutdown.
 */
export abstract class SqlBase<
  N = unknown,
  O extends object = object,
  C extends object = O,
> implements SqlExecutor {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its server: `mixed` for a SQL database (it is queried, and a
   * database may also push to it, e.g. a `LISTEN`). A driver that differs overrides it. Read by
   * `SqlHost` to decide when the connection opens (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'mixed';

  /**
   * Whether a connection of the driver opens at start when neither its own `eager` (option or
   * key) nor `SQL_EAGER` says: off, so it opens on its first statement. A memory driver says
   * `true`: it loads no library and opens nothing real, so its `native` reads right after the
   * start; `eager: false` still makes it open on its first use.
   */
  static defaultEager = false;

  /** The name of the connection, unique among the SQL connections of the process. */
  readonly name: string;
  /** The driver, e.g. `postgres`. */
  readonly tech: string;
  private readonly _activeTransactions = new WeakMap<object, SqlTransaction>();
  /** The client each open transaction runs on; `undefined` where the driver gives none. */
  private readonly _transactionNatives = new WeakMap<SqlTransaction, object | undefined>();
  /** The outermost transaction of a savepoint's one; a transaction of its own has no entry. */
  private readonly _transactionRoots = new WeakMap<SqlTransaction, SqlTransaction>();
  /** The turns of the transactions, which leave one connection of the pool free. */
  private readonly _slots = new TransactionSlots(() =>
    this._native === undefined ? undefined : this.poolMaxOf?.(this._native),
  );
  private _savepoints = 0;
  private _native: N | undefined;
  private readonly _settings: SqlSettings<O, C>;
  private readonly _libraryGiven: unknown;
  private _resolved: O | undefined;
  private _leyyo: SqlBaseLeyyo<O> | undefined;
  private _openedAt: number | undefined;
  private _ownHooks: HookSet<SqlHook> | undefined;
  private _uniques: ReadonlyMap<string, readonly string[]> | undefined;
  private _connecting: Promise<void> | undefined;
  private _openAbort: AbortController | undefined;

  /**
   * Takes the driver, the name, where the settings come from and what `.native(...)` gave.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: SqlSettings<O, C>,
    library?: unknown,
  ) {
    const given = name ?? SQL_DEFAULT_NAME;
    if (!NAME.test(given)) {
      const driver = new.target.name;
      throw new DeveloperError('leyyo.sql.invalid-name', 'A SQL connection name is kebab-case', {
        name: given,
        driver,
        hint: 'Connection names are lookup keys, config prefixes (SQL_{DRIVER}_{NAME}_*), health check names and metric labels; kebab-case keeps one form.',
        fix: `Give the setup a kebab-case name: ${driver}.named('orders-admin').configure(...), or ${driver}.configure(...) for main.`,
      });
    }
    this.tech = tech;
    this.name = given;
    this._settings = settings;
    this._libraryGiven = library;
    // Options given in code are checked at attach; a config section checks itself at its load.
    if ('options' in settings) {
      sqlLimits.check(settings.options);
      this._checkScope(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): SqlBaseLeyyo<O> {
    this._leyyo ??= {
      options: () => this._options(),
      isEager: () =>
        !this._isPerRequest(this._areaSettings()?.eager) &&
        (this._areaSettings()?.eager ?? this.eagerOf(this._options())),
      library: this._libraryGiven,
      setHooks: (own) => {
        this._ownHooks = own;
      },
      setUniques: (uniques) => {
        this._uniques = new Map(
          Object.entries(uniques).map(([k, fields]) => [k.toLowerCase(), [...fields]]),
        );
      },
      statementTimeoutMs: () => this.statementTimeoutOf(this._options()),
      acquire: (acquiring, giveBack) =>
        this.acquireWithin(acquiring, this.acquireTimeoutOf(this._options()), giveBack),
    };
    return this._leyyo;
  }

  /**
   * The client of the driver's library (a pool, a database handle), for what Leyyo does not offer.
   * With `connectionScope` `process` it is one object for the process; with `request` it may be
   * the client of the current request only: read it where it is used, never keep it in a field or
   * across requests (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.sql.not-open` before the connection is open.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.sql.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The connection opens at bootstrap when it is eager (eager: true, SQL_<DRIVER>_EAGER, SQL_EAGER), else on its first statement, and closes at shutdown; before and after, there is no native client.',
          fix: `Read native after a statement of the connection, await sqls.get(${this.constructor.name}, '${this.name}').connect() before it, or open it at start with .configure({ eager: true }) (SQL_EAGER=true).\nIn a script without the lifecycle, call await connection.connect() first.`,
        },
      );
    }
    return this._native;
  }

  /**
   * How long the client of the connection lives: `process` (default), one client opened at
   * bootstrap and shared by every call until shutdown, so `native` is the same object for every
   * call; `request`, one client per request (an edge driver), so `native` belongs to the request
   * that reads it and is never kept beyond it. Read from the options, so after the config is
   * loaded for a config section.
   */
  get connectionScope(): SqlConnectionScope {
    return this._scopeOf(this._options());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the connection is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly SqlConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** What the driver does with its server: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'mixed';
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /**
   * Opens the connection: `SqlHost` calls it at bootstrap for an eager connection, else its first
   * statement does (through `connections`). Does nothing when it is open. A config section given to `.configure(...)` is read here, after the config is loaded. Once it is
   * open, the hooks are told (`opened`), without waiting for them: the connection's own
   * (`.hook(...)` of its setup) when it has any, else those of `sqls.hook(...)` and of every data
   * source.
   * @throws {ConfigLoadError} when the section's values are missing or wrong,
   * {DeveloperError} `leyyo.core.config.wrong-config` when the reference names another section,
   * {SqlUnavailableError} and the other error classes, mapped from the library's error. A second
   * call while one is in flight waits for that one, so only one client is ever opened.
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): the driver gets it, and a client that opens anyway is closed.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    if (this._connecting !== undefined) {
      return this._connecting;
    }
    signal?.throwIfAborted();
    // A missing or wrong config is the config's error, never one of the database.
    const options = this._options();
    const controller = new AbortController();
    this._openAbort = controller;
    const opening =
      signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const connecting = this._open(options, opening);
    this._connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this._connecting === connecting) {
        this._connecting = undefined;
        this._openAbort = undefined;
      }
    }
  }

  /** Opens the client, then tells the hooks; `connect` keeps it in flight. */
  private async _open(options: O, signal: AbortSignal): Promise<void> {
    try {
      const native = await this.open(options, signal);
      if (signal.aborted) {
        await this.shut(native);
        signal.throwIfAborted();
      }
      this._native = native;
    } catch (e) {
      // A signal aborted without an error of its own (`abort()`) says nothing about the database.
      const isPlainAbort = signal.aborted && e === signal.reason && !(e instanceof BaseError);
      throw isPlainAbort
        ? new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' })
        : this.mapError(e, 'connect');
    }
    this._openedAt = Date.now();
    sourceHookTool.opened(sqlHooks, {
      area: 'sql',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._settings,
      options,
      library: this._libraryGiven,
      own: this._ownHooks,
    });
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. The
   * same hooks as at `connect` are told (`closed`), without waiting for them. An open still in
   * flight is waited for and its client closed, so none is left behind.
   * @throws {SqlDatabaseError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    if (this._connecting !== undefined) {
      if (this.canAbortOpen) {
        this._openAbort?.abort(
          new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' }),
        );
      }
      // Its failure belongs to the caller of `connect`; there is nothing to close then.
      await this._connecting.catch(() => undefined);
    }
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    // Taken before the wait: a `connect` meanwhile opens a connection with a time of its own.
    const openedAt = this._openedAt;
    this._openedAt = undefined;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      // The connection counts as closed even when the library failed to close it.
      this._closed(openedAt);
    }
  }

  /**
   * Runs one statement with its parameters on a connection of the pool.
   * @throws {SqlUnavailableError} when the connection is not open, and the other error classes,
   * mapped from the library's error.
   */
  async execute<R = Record<string, unknown>>(
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    // Inside a transaction of this connection (`transaction(...)`, `@Transactional`), it runs there.
    const open = sqlTransactionScope.current(this.name);
    if (open !== undefined) {
      return open.execute<R>(sql, params);
    }
    const startedAt = performance.now();
    try {
      const answer = await this._execute<R>(sql, params, true);
      this._ended(startedAt, 'execute', false, sql, params, answer);
      return answer;
    } catch (e) {
      this._ended(startedAt, 'execute', false, sql, params, { error: e });
      throw e;
    }
  }

  async *stream<R = Record<string, unknown>>(sql: string, params?: SqlParams): AsyncIterable<R> {
    const open = sqlTransactionScope.current(this.name);
    if (open !== undefined) {
      yield* open.stream<R>(sql, params);
      return;
    }
    const connection = connections.find('sql', this.name);
    connection?.assertUp();
    await this._openOnUse(connection);
    const native = this._native;
    if (native === undefined) {
      throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'stream' });
    }
    const idleMs = this.streamIdleTimeoutOf(this._options());
    yield* this._mapped(
      this._idleBounded(this.streamRows<R>(native, sql, params), idleMs),
      'stream',
      sql,
      params,
    );
  }

  /**
   * How long a stream of the connection waits for its reader to take the next row:
   * `streamIdleTimeoutMs` of the options, `SQL_TIMEOUT_DEFAULTS.streamIdleMs` without it; `0` turns
   * it off.
   */
  protected streamIdleTimeoutOf(options: O): number {
    const given = (options as { readonly streamIdleTimeoutMs?: unknown }).streamIdleTimeoutMs;
    return typeof given === 'number' ? given : SQL_TIMEOUT_DEFAULTS.streamIdleMs;
  }

  /**
   * How long a statement of the connection may run: `statementTimeoutMs` of the options,
   * `SQL_TIMEOUT_DEFAULTS.statementMs` without it; `0` turns it off.
   */
  protected statementTimeoutOf(options: O): number {
    const given = (options as { readonly statementTimeoutMs?: unknown }).statementTimeoutMs;
    return typeof given === 'number' ? given : SQL_TIMEOUT_DEFAULTS.statementMs;
  }

  /**
   * The most connections the pool of `native` may have now, less those held for good (a `LISTEN`):
   * of a pool of two or more, open transactions leave one free for the work beside them.
   * A driver without it, or `undefined`, has no pool or no limit.
   */
  protected poolMaxOf?(native: N): number | undefined;

  /**
   * How long a caller waits for a free connection of the pool: `pool.acquireTimeoutMs` of the
   * options, `SQL_TIMEOUT_DEFAULTS.acquireMs` without it; `0` turns it off.
   */
  protected acquireTimeoutOf(options: O): number {
    const pool = (options as { readonly pool?: { readonly acquireTimeoutMs?: unknown } }).pool;
    const given = pool?.acquireTimeoutMs;
    return typeof given === 'number' ? given : SQL_TIMEOUT_DEFAULTS.acquireMs;
  }

  /**
   * The rows of a driver's stream, ended when the reader takes no row for `idleMs`: a reader that
   * just stops (an aborted response whose writer never ends the loop) would hold the connection of
   * the stream forever. The stream ends then, its connection goes back at once, and the reader's
   * next read throws `SqlTimeoutError`.
   * @yields {R} Each row as it comes.
   */
  private async *_idleBounded<R>(rows: AsyncGenerator<R>, idleMs: number): AsyncGenerator<R> {
    if (idleMs <= 0) {
      yield* rows;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    let ended: Promise<unknown> | undefined;
    let isDone = false;
    try {
      for (;;) {
        const next = await rows.next();
        if (next.done === true) {
          isDone = true;
          return;
        }
        timer = setTimeout(() => {
          // The driver's stream is paused at a row: ending it now runs its cleanup.
          ended = rows.return(undefined).catch(() => undefined);
        }, idleMs);
        timer.unref();
        yield next.value;
        clearTimeout(timer);
        if (ended !== undefined) {
          await ended;
          throw new SqlTimeoutError(
            `The reader of a stream of SQL database ${this.name} took no row for ${String(idleMs)} ms; the stream ended and gave its connection back`,
            { connection: this.name, driver: this.tech, op: 'stream', streamIdleTimeoutMs: idleMs },
          );
        }
      }
    } finally {
      clearTimeout(timer);
      if (ended !== undefined) {
        await ended;
      } else if (!isDone) {
        // Broken off by the reader, or failed: the driver's stream ends and cleans up.
        await rows.return(undefined);
      }
    }
  }

  /**
   * Waits at most `timeoutMs` for a connection of the pool (`0`: as long as it takes); a
   * connection that comes after the wait gave up goes back at once with `giveBack`.
   * @throws {SqlTimeoutError} when no connection was free in time: the pool is busy, not the
   * database down, so an optional connection is not marked down.
   */
  protected async acquireWithin<T>(
    acquiring: Promise<T>,
    timeoutMs: number,
    giveBack: (connection: T) => void,
  ): Promise<T> {
    if (timeoutMs <= 0) {
      return acquiring;
    }
    let timer: NodeJS.Timeout | undefined;
    // Written by the timer.
    const wait = { isLate: false };
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        wait.isLate = true;
        reject(
          new SqlTimeoutError(
            `SQL database ${this.name} had no free connection for ${String(timeoutMs)} ms`,
            {
              connection: this.name,
              driver: this.tech,
              op: 'acquire',
              acquireTimeoutMs: timeoutMs,
            },
          ),
        );
      }, timeoutMs);
    });
    try {
      return await Promise.race([acquiring, late]);
    } finally {
      clearTimeout(timer);
      if (wait.isLate) {
        acquiring.then(giveBack, () => undefined);
      }
    }
  }

  /**
   * Whether `work` settled within `timeoutMs`; never rejects, so the caller reads the outcome of
   * `work` itself. A driver bounds the cleanup of a broken-off stream with it: a peer that stops
   * answering must not hold the reader's `return()` or the connection forever.
   */
  protected async settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        work.then(
          () => true,
          () => true,
        ),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async batch(
    sql: string,
    paramSets: readonly SqlParams[],
  ): Promise<{ readonly affected: number }> {
    if (paramSets.length === 0) {
      return { affected: 0 };
    }
    return this.transaction((tx) => tx.batch(sql, paramSets));
  }

  /**
   * Resolves a live transaction owned by this connection. Passing the connection itself uses
   * the current async scope. A foreign, ended, or unknown transaction resolves to undefined.
   * This lookup never starts a transaction or borrows a database connection.
   */
  activeTransaction(candidate: object = this): SqlTransaction | undefined {
    const tx = candidate === this ? sqlTransactionScope.current(this.name) : candidate;
    return tx === undefined ? undefined : this._activeTransactions.get(tx);
  }

  /**
   * The outermost open transaction `candidate` belongs to: the same object in the transaction and
   * in every savepoint of it, so what is remembered per transaction (the rows it wrote, a listener
   * already added) is keyed by it. `candidate` is read as by `activeTransaction`, and the answer is
   * undefined where that one is.
   */
  rootTransaction(candidate: object = this): SqlTransaction | undefined {
    const tx = this.activeTransaction(candidate);
    return tx === undefined ? undefined : (this._transactionRoots.get(tx) ?? tx);
  }

  /**
   * The client of the driver's library that holds the open transaction of this connection: the one
   * pooled client (pg's `PoolClient`, a mysql2 or Oracle connection, the `Transaction` of mssql or
   * node-firebird, the `DatabaseSync` of SQLite) its statements run on, for what must run inside
   * that transaction without going through `execute`: an ORM or a query builder that shares the
   * connection hands it to its own library, so its statements are committed or rolled back with
   * the rest. `candidate` is read as by `activeTransaction`: the connection itself (or nothing) for
   * the transaction of the running call, or a `tx`; a savepoint gives the client of its
   * transaction. Without an open transaction (none, a foreign or an ended one) it is `undefined`,
   * and the caller uses `native` (the pool) instead. The lookup starts no transaction and borrows
   * no connection.
   *
   * The client belongs to the transaction. The caller may run statements on it, and set and roll
   * back to savepoints of its own; it never commits or rolls back the transaction (no `COMMIT`,
   * `ROLLBACK`, `client.commit()`, an auto-commit statement or DDL that commits by itself), never
   * begins another on it, never releases, closes or destroys it, never changes its session for
   * later callers, and never keeps it beyond the work of the transaction: after the commit or
   * rollback it is back in the pool and serves other callers. Read it where it is used, each time.
   * Its statements are not measured or logged by the connection, and its errors are the
   * library's: `mapError(e)` turns them into the error classes of the package.
   * @throws {DeveloperError} `leyyo.sql.no-transaction-native` inside an open transaction of a
   * driver whose transactions hold no client of the library.
   */
  activeNative(candidate: object = this): unknown {
    const tx = this.activeTransaction(candidate);
    if (tx === undefined) {
      return undefined;
    }
    const native = this._transactionNatives.get(tx);
    if (native === undefined) {
      throw new DeveloperError(
        'leyyo.sql.no-transaction-native',
        `${this.tech} (${this.name}) gives no native client of its open transaction`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The driver runs its transactions without one client of its library that other code could run statements on; falling back to native (the pool) would run them outside the transaction.',
          fix: 'Run the statements of the transaction through tx.execute, tx.stream and tx.batch (or the connection, which joins it), or use a driver whose transactions give their client.',
        },
      );
    }
    return native;
  }

  /**
   * Runs `work` in a transaction on one connection of the pool: its statements (`tx.execute`,
   * `tx.stream`, `tx.batch`, and every `execute`, `stream` and `batch` of this connection made
   * while it runs, such as a repository's) are committed when it ends, rolled back when it throws;
   * the error of the work is thrown again as it is (one of its own code is never mapped). Inside an
   * open transaction of this connection the work joins it. A conflict with another transaction
   * (`SqlDeadlockError`) runs the whole work again, `retries` times, after 50, 100, 200... ms (at most 1 s, ±20 %), through
   * `retryTool` of `@leyyo/util-retry`; `signal` ends the waits.
   * @throws {SqlUnavailableError} when the connection is not open, and the other error classes,
   * mapped from the library's error.
   * @throws {DeveloperError} `leyyo.sql.transaction-ended` for a statement after the work ended,
   * `leyyo.sql.unsupported-transaction` for options the database has not.
   */
  async transaction<T>(
    work: (tx: SqlTransaction) => Promise<T>,
    options: SqlTransactionOptions = {},
  ): Promise<T> {
    // Inside a transaction of this connection, the work joins it (Spring's `required`).
    const open = sqlTransactionScope.current(this.name);
    if (open !== undefined) {
      return work(open);
    }
    return retryTool.run(() => this._transactionOnce(work, options), {
      ...TRANSACTION_RETRY,
      times: options.retries ?? this.transactionRetries,
      isRetryable: (e) => e instanceof SqlDeadlockError,
      signal: options.signal,
    });
  }

  /**
   * Runs `work` outside the open transaction of this connection (Spring's `not_supported`): its
   * statements run on connections of their own, are kept when the transaction is rolled back, and a
   * `transaction` inside starts a new one. Without an open transaction it only runs `work`. The open
   * transaction keeps its connection and its locks meanwhile: `work` needs a second connection of the
   * pool, and waits for good (until a timeout) for a row the transaction holds.
   */
  outsideTransaction<T>(work: () => Promise<T>): Promise<T> {
    return sqlTransactionScope.without(this.name, work);
  }

  /**
   * Runs `work` after a savepoint of the open transaction of this connection (Spring's `nested`):
   * its statements (every `execute`, `stream` and `batch` of this connection made while it runs)
   * stay in that transaction; when `work` throws, only they are undone (a rollback to the
   * savepoint) and the error goes on as it is, so the caller may catch it and commit the rest.
   * Work registered with `afterCommit` inside runs after the outer commit, and never when the
   * savepoint was rolled back. Savepoints of one transaction run one after another: two at once
   * on its one connection would undo each other's statements.
   * @throws {DeveloperError} `leyyo.sql.savepoint-outside` without an open transaction of this
   * connection, `leyyo.sql.unsupported-transaction` where the database has no savepoints.
   * @throws {SqlDatabaseError} and the other error classes when the savepoint cannot be set,
   * released or rolled back to (the work's changes are then not known to be undone).
   */
  async savepoint<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const outer = sqlTransactionScope.current(this.name);
    if (outer === undefined) {
      throw new DeveloperError(
        'leyyo.sql.savepoint-outside',
        `A savepoint of the SQL connection "${this.name}" needs its open transaction`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A savepoint marks a point inside a running transaction; without one there is nothing to roll back to.',
          fix: "Call savepoint(...) inside transaction(...) or a method with @Transactional, or use @Transactional({ propagation: 'nested' }), which opens a transaction when none is open.",
        },
      );
    }
    this._savepoints += 1;
    const statements = this.savepointSql(`leyyo_sp_${String(this._savepoints)}`);
    await outer.execute(statements.save);
    let isOpen = true;
    const committed: (() => void)[] = [];
    const assertOpen = (): void => {
      if (!isOpen) {
        throw new DeveloperError(
          'leyyo.sql.transaction-ended',
          `A statement of the SQL connection "${this.name}" came after its savepoint ended`,
          {
            connection: this.name,
            driver: this.tech,
            hint: 'The work of a savepoint ended; a statement it started later runs outside it.',
            fix: 'Await every statement of the work before it returns.',
          },
        );
      }
    };
    const facade: SqlTransaction = {
      execute: <R>(sql: string, params?: SqlParams): Promise<SqlResult<R>> => {
        assertOpen();
        return outer.execute<R>(sql, params);
      },
      stream: <R>(sql: string, params?: SqlParams): AsyncIterable<R> => {
        assertOpen();
        return outer.stream<R>(sql, params);
      },
      batch: (sql, paramSets) => {
        assertOpen();
        return outer.batch(sql, paramSets);
      },
      afterCommit: (later) => {
        assertOpen();
        committed.push(later);
      },
    };
    this._activeTransactions.set(facade, facade);
    // A savepoint runs on the client of its transaction.
    this._transactionNatives.set(facade, this._transactionNatives.get(outer));
    this._transactionRoots.set(facade, this._transactionRoots.get(outer) ?? outer);
    const end = (): void => {
      isOpen = false;
      this._activeTransactions.delete(facade);
    };
    let result: T;
    try {
      result = await sqlTransactionScope.run(
        this.name,
        facade,
        () => isOpen,
        () => work(facade),
      );
    } catch (e) {
      end();
      // A rollback to the savepoint that fails leaves the work's statements in the transaction:
      // that error is thrown, so the caller never commits them believing they were undone.
      try {
        await outer.execute(statements.rollback);
      } catch (failed) {
        // A deadlock that ended the whole transaction (SQL Server) took the savepoint with it:
        // the caller hears the deadlock, which `retries` repeats.
        if (e instanceof SqlDeadlockError) {
          throw e;
        }
        log.warn('the work of a savepoint failed, and its rollback too', e, {
          connection: this.name,
          driver: this.tech,
        });
        throw failed;
      }
      throw e;
    }
    end();
    if (statements.release !== undefined) {
      await outer.execute(statements.release);
    }
    for (const later of committed) {
      outer.afterCommit(later);
    }
    return result;
  }

  /**
   * The statements of a savepoint named `name`: set, release (none where the database releases
   * them only with the transaction) and roll back to. The SQL standard's by default; a driver of
   * another dialect overrides it, one without savepoints throws `unsupported(...)` there.
   */
  protected savepointSql(name: string): {
    readonly save: string;
    readonly release?: string;
    readonly rollback: string;
  } {
    return {
      save: `SAVEPOINT ${name}`,
      release: `RELEASE SAVEPOINT ${name}`,
      rollback: `ROLLBACK TO SAVEPOINT ${name}`,
    };
  }

  /**
   * How many times a transaction runs again after a conflict when its options say nothing: `0`. No
   * driver changes it, those of leyyo/newsql-mono neither: a run again repeats the side effects of
   * the work, so only the caller, who knows the work, asks for it with `retries`. A driver may
   * still override it.
   */
  protected readonly transactionRetries: number = 0;

  /**
   * One run of a transaction, once open transactions leave a connection of the pool free for the
   * work beside them. A transaction beside an open one takes that connection: the open one waits
   * for it.
   */
  private async _transactionOnce<T>(
    work: (tx: SqlTransaction) => Promise<T>,
    options: SqlTransactionOptions,
  ): Promise<T> {
    if (sqlTransactionScope.isBeside(this.name)) {
      return this._transactionOn(work, options);
    }
    const connection = connections.find('sql', this.name);
    connection?.assertUp();
    // Opened first: the size of the pool is known then.
    await this._openOnUse(connection);
    const timeoutMs = this.acquireTimeoutOf(this._options());
    const release = await this._slots.take(
      timeoutMs,
      () =>
        new SqlTimeoutError(
          `SQL database ${this.name} had no free connection for a transaction for ${String(timeoutMs)} ms`,
          {
            connection: this.name,
            driver: this.tech,
            op: 'acquire',
            acquireTimeoutMs: timeoutMs,
          },
        ),
    );
    try {
      return await this._transactionOn(work, options);
    } finally {
      release();
    }
  }

  /** The transaction itself, on a connection of the pool. */
  private async _transactionOn<T>(
    work: (tx: SqlTransaction) => Promise<T>,
    options: SqlTransactionOptions,
  ): Promise<T> {
    const connection = connections.find('sql', this.name);
    connection?.assertUp();
    await this._openOnUse(connection);
    const native = this._native;
    if (native === undefined) {
      throw new SqlUnavailableError({
        connection: this.name,
        driver: this.tech,
        op: 'transaction',
      });
    }
    if (this.begin === undefined) {
      throw this.unsupported(
        'transactions through this driver',
        'Run the statements one by one with execute, or use the transactions of the native client.',
      );
    }
    let tx: SqlNativeTransaction;
    try {
      tx = await this.begin(native, options);
    } catch (e) {
      throw this.mapError(e, 'transaction');
    }
    let isOpen = true;
    const assertOpen = (): void => {
      if (!isOpen) {
        throw new DeveloperError(
          'leyyo.sql.transaction-ended',
          `A statement ran after the transaction of ${this.name} ended`,
          {
            connection: this.name,
            driver: this.tech,
            hint: 'A transaction ends when its work ends: it is committed or rolled back then, and runs nothing more.',
            fix: 'Await every tx.execute (and read every tx.stream) inside the work of transaction(...), and never keep tx for later.',
          },
        );
      }
    };
    const execute = async <R>(sql: string, params?: SqlParams): Promise<SqlResult<R>> => {
      assertOpen();
      const startedAt = performance.now();
      try {
        const answer = await tx.run<R>(sql, params);
        this._ended(startedAt, 'execute', true, sql, params, answer);
        return answer;
      } catch (e) {
        const error = this.mapError(e, 'transaction');
        this._ended(startedAt, 'execute', true, sql, params, { error });
        throw error;
      }
    };
    const committed: (() => void)[] = [];
    const facade: SqlTransaction = {
      execute,
      afterCommit: (work) => {
        assertOpen();
        committed.push(work);
      },
      stream: <R>(sql: string, params?: SqlParams): AsyncIterable<R> => {
        assertOpen();
        return tx.stream === undefined
          ? this._rowsOf(execute<R>(sql, params))
          : this._mapped(tx.stream<R>(sql, params), 'transaction', sql, params);
      },
      batch: (sql, paramSets) => {
        assertOpen();
        // One statement for the metrics and the log, whether the driver sends it at once or one
        // set at a time.
        return this._batched(tx, sql, paramSets);
      },
    };
    this._activeTransactions.set(facade, facade);
    this._transactionNatives.set(facade, tx.native);
    const end = (): void => {
      isOpen = false;
      this._activeTransactions.delete(facade);
    };
    let result: T;
    try {
      // The statements of the connection made inside the work (a repository's) join it.
      result = await sqlTransactionScope.run(
        this.name,
        facade,
        () => isOpen,
        () => work(facade),
      );
    } catch (e) {
      end();
      // The work's error is what the caller hears, as it is: the statements of tx map their own
      // errors, and an error of the work's own code is never taken for the database's. A failed
      // rollback only ends the transaction.
      await tx.rollback().catch(() => undefined);
      throw e;
    }
    end();
    try {
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => undefined);
      throw this.mapError(e, 'transaction');
    }
    for (const work of committed) {
      try {
        work();
      } catch (e) {
        log.warn('work after the commit of a transaction failed', BaseError.cast(e), {
          connection: this.name,
          driver: this.tech,
        });
      }
    }
    return result;
  }

  /**
   * The rows of an answer read whole.
   * @yields {R} Each row.
   */
  private async *_rowsOf<R>(answer: Promise<SqlResult<R>>): AsyncGenerator<R> {
    yield* (await answer).rows;
  }

  /**
   * The rows of a driver's stream, its errors mapped (`op` names the call in them).
   * @yields {R} Each row as it comes.
   */
  private async *_mapped<R>(
    rows: AsyncIterable<R>,
    op: 'stream' | 'transaction',
    sql: string,
    params: SqlParams | undefined,
  ): AsyncGenerator<R> {
    // Measured as one statement, until its last row is read (or the reader stops).
    const startedAt = performance.now();
    let read = 0;
    // A reader that stops early ends the stream; only an error of the stream fails it.
    let error: BaseError | undefined;
    try {
      for await (const row of rows) {
        read += 1;
        yield row;
      }
    } catch (e) {
      error = this.mapError(e, op);
      throw error;
    } finally {
      this._ended(
        startedAt,
        'stream',
        op === 'transaction',
        sql,
        params,
        error === undefined ? { rows: read } : { error },
      );
    }
  }

  /** A `batch` of a transaction, measured and logged as one statement. */
  private async _batched(
    tx: SqlNativeTransaction,
    sql: string,
    paramSets: readonly SqlParams[],
  ): Promise<{ readonly affected: number }> {
    const startedAt = performance.now();
    const sets = paramSets.length;
    let affected = 0;
    try {
      if (tx.batch !== undefined) {
        affected = await tx.batch(sql, paramSets);
      } else {
        for (const params of paramSets) {
          affected += (await tx.run(sql, params)).affected;
        }
      }
    } catch (e) {
      const error = this.mapError(e, 'transaction');
      this._ended(startedAt, 'batch', true, sql, undefined, { error, sets });
      throw error;
    }
    this._ended(startedAt, 'batch', true, sql, undefined, { affected, sets });
    return { affected };
  }

  /**
   * Counts and times a statement that ended (`sqlMetrics`) and writes its line when the statement
   * log is on (`sqlStatementLog`); with the log off, nothing more is built.
   */
  private _ended(
    startedAt: number,
    op: SqlStatement['op'],
    isInTransaction: boolean,
    sql: string,
    params: SqlParams | undefined,
    end: SqlStatementEnd,
  ): void {
    const durationMs = performance.now() - startedAt;
    const isFailed = 'error' in end;
    sqlMetrics.executed(this.name, isFailed ? 'error' : 'ok', durationMs / 1000);
    if (!sqlStatementLog.isOn) {
      return;
    }
    const counts = isFailed
      ? { result: 'error' as const, error: end.error }
      : {
          result: 'ok' as const,
          ...(end.rows === undefined
            ? {}
            : { rows: typeof end.rows === 'number' ? end.rows : end.rows.length }),
          ...(end.affected === undefined ? {} : { affected: end.affected }),
        };
    sqlStatementLog.write(
      this.name,
      this.tech,
      {
        op,
        isInTransaction,
        sql,
        ...(params === undefined ? {} : { params }),
        ...(end.sets === undefined ? {} : { sets: end.sets }),
        ...counts,
      },
      durationMs,
    );
  }

  /**
   * The health check of the database: runs `pingSql` on a connection of the pool; not measured.
   * @throws {SqlUnavailableError} when the connection is not open, and the other error classes,
   * mapped from the library's error.
   */
  async ping(): Promise<void> {
    await this._execute(this.pingSql);
  }

  /** The statement of `ping`; `SELECT 1` by default, a driver whose SQL needs more changes it. */
  protected readonly pingSql: string = 'SELECT 1';

  /**
   * Runs a statement and tells the state of an optional connection the result; while it is down,
   * a statement (not the ping, which tells whether it is back) fails at once.
   */
  private async _execute<R>(
    sql: string,
    params?: SqlParams,
    isStatement = false,
  ): Promise<SqlResult<R>> {
    const connection = connections.find('sql', this.name);
    if (isStatement) {
      connection?.assertUp();
      // A connection left for its first use opens here; concurrent first statements share one
      // open. The ping of the health check opens only a required one (`@leyyo/core`).
      await this._openOnUse(connection);
    }
    try {
      const native = this._native;
      if (native === undefined) {
        throw new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'execute' });
      }
      const result = await this.run<R>(native, sql, params);
      connection?.report();
      return result;
    } catch (e) {
      const error = this.mapError(e, 'execute');
      connection?.report(error);
      throw error;
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the platform comes back as it is.
   */
  mapError(e: unknown, op = 'execute'): BaseError {
    if (e instanceof BaseError) {
      return e;
    }
    const cls = this.errorClassOf(e) ?? SqlDatabaseError;
    const constraint = this.constraintOf(e);
    const params = {
      connection: this.name,
      driver: this.tech,
      op,
      ...(constraint === undefined ? {} : { constraint }),
      ...(cls === SqlDuplicateError ? this._duplicateOf(e, constraint) : {}),
      ...(this.isAmbiguous(e) ? { isAmbiguous: true } : {}),
    };
    const raised = cls === SqlRaisedError ? this.raisedMessageOf(e) : undefined;
    if (raised !== undefined && raised !== '') {
      return SqlRaisedError.from(e, raised, params);
    }
    return cls.from(e, params);
  }

  /**
   * Whether an error of the library leaves it unknown if the statement was done: the connection
   * broke while it ran, so a commit may have happened anyway. The mapped error then carries
   * `isAmbiguous: true`, and a caller that retries it may write twice. By default an error whose
   * `code` is one of `ambiguousCodes`; a driver whose database tells it otherwise overrides this.
   */
  protected isAmbiguous(e: unknown): boolean {
    const code = this.fieldOf(e, 'code');
    return typeof code === 'string' && this.ambiguousCodes.has(code);
  }

  /** The error codes of the database that leave a statement's result unknown; none by default. */
  protected readonly ambiguousCodes: ReadonlySet<string> = new Set();

  /**
   * Whether an error of the library is a failed constraint: it maps to `SqlDuplicateError` or
   * `SqlIntegrityError`. A driver that reads the constraint's name from the message asks it first.
   */
  protected isConstraintFailure(e: unknown): boolean {
    const cls = this.errorClassOf(e);
    return cls === SqlDuplicateError || cls === SqlIntegrityError;
  }

  /**
   * The constraint that failed, when the library tells it; the `constraint` field of the error by
   * default (pg, mysql2).
   */
  protected constraintOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('constraint' in e)) {
      return undefined;
    }
    return typeof e.constraint === 'string' ? e.constraint : undefined;
  }

  /**
   * The table of a taken key, when the library tells it; the `table` field of the error by default
   * (pg). Asked only for a `SqlDuplicateError`.
   */
  protected tableOf(e: unknown): string | undefined {
    const table = this.fieldOf(e, 'table');
    return typeof table === 'string' && table !== '' ? table : undefined;
  }

  /**
   * The columns of a taken key, when the library tells them (never their values); a driver whose
   * library never tells them has none. Asked only for a `SqlDuplicateError`; the fields declared with `.uniques(...)` of the
   * setup win over them.
   */
  protected fieldsOf?(e: unknown): readonly string[] | undefined;

  /**
   * A name as the database writes it in a message, without its quotes (`"email"`, `` `email` ``,
   * `[email]`) and its schema (`dbo.users`); `undefined` when it is no plain name (an expression
   * of an index: `lower(email)`).
   */
  protected nameOf(raw: string): string | undefined {
    const last = raw.trim().split('.').pop() ?? '';
    const name = /^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\p{L}_][\p{L}\p{N}_$#]*))$/u.exec(last);
    return name === null ? undefined : (name[1] ?? name[2] ?? name[3] ?? name[4]);
  }

  /**
   * The message of an error the database code raised on purpose; the message of the error by
   * default. A driver strips what the library adds around it (codes, stack lines).
   */
  protected raisedMessageOf(e: unknown): string | undefined {
    return e instanceof Error ? e.message : undefined;
  }

  /** A field of a library error (`code`, `errno`, `number`, ...); `undefined` when it has none. */
  protected fieldOf(e: unknown, field: string): unknown {
    return typeof e === 'object' && e !== null && field in e
      ? (e as Record<string, unknown>)[field]
      : undefined;
  }

  /**
   * Whether `code` is an error code of a Node.js socket that could not connect or broke: one of
   * `networkErrors.codes` of `@leyyo/core`, the one table of leyyo.
   */
  protected isNetworkCode(code: unknown): boolean {
    return typeof code === 'string' && networkErrors.codes.has(code);
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /**
   * The table and the fields of a taken key: the fields declared for its constraint (by the table
   * and the name, else by the name), else those the library tells. Never the values.
   */
  private _duplicateOf(
    e: unknown,
    constraint: string | undefined,
  ): { table?: string; fields?: string[] } {
    const table = this.tableOf(e);
    const name = constraint?.toLowerCase();
    const declared =
      name === undefined || this._uniques === undefined
        ? undefined
        : ((table === undefined
            ? undefined
            : this._uniques.get(`${table.toLowerCase()}.${name}`)) ?? this._uniques.get(name));
    const fields = declared ?? this.fieldsOf?.(e);
    return {
      ...(table === undefined ? {} : { table }),
      ...(fields === undefined || fields.length === 0 ? {} : { fields: [...fields] }),
    };
  }

  /** Tells the hooks that the connection closed, with how long it was open. */
  private _closed(openedAt: number | undefined): void {
    if (openedAt !== undefined) {
      sourceHookTool.closed(sqlHooks, {
        area: 'sql',
        tech: this.tech,
        name: this.name,
        openedAt,
        own: this._ownHooks,
      });
    }
  }

  /**
   * Opens a connection left for its first use (`connection.ensureOpen()` of `@leyyo/core`):
   * nothing once it is open, and nothing without a `SqlHost` (a script that opens it itself).
   */
  private async _openOnUse(connection: Connection | undefined): Promise<void> {
    if (connection !== undefined && this._native === undefined) {
      await connection.ensureOpen();
    }
  }

  /** `SQL_EAGER`, once the config is loaded. */
  private _areaSettings(): SqlConfig | undefined {
    return config.isLoaded ? config.get(SqlConfig) : undefined;
  }

  /** The options, resolved once. */
  private _options(): O {
    this._resolved ??= this._optionsOf(this._settings);
    return this._resolved;
  }

  private _optionsOf(settings: SqlSettings<O, C>): O {
    const read = sourceSettings.read(settings, { area: 'sql', name: this.name });
    if ('options' in read) {
      return read.options;
    }
    // Checked once more after `toOptions`: a driver may turn the config's values.
    const options = this.toOptions(read.config);
    sqlLimits.check(options);
    this._checkScope(options);
    return options;
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` with the request scope.
   * @throws {DeveloperError} `leyyo.sql.unsupported-scope`, `leyyo.sql.eager-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && (options as { readonly eager?: boolean }).eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.sql.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the pooled drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): SqlConnectionScope {
    const given = (options as { readonly connectionScope?: SqlConnectionScope }).connectionScope;
    return given ?? 'process';
  }

  /**
   * Whether the connection has the request scope, so nothing opens it at start: its client opens
   * per request.
   * @throws {DeveloperError} `leyyo.sql.eager-request` when `SQL_EAGER` (`area`) turns it on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this._options()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('SQL_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a connection with the request scope at start.
   * @throws {DeveloperError} `leyyo.sql.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.sql.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the connection cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" connection (or set it false) and unset SQL_EAGER and SQL_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  /**
   * Creates the client of the library from the options and checks that the database answers. A
   * driver loads its library here (`await import(...)`, types with `import type`), so an
   * application whose connection never opens never loads it.
   */
  protected abstract open(options: O, signal?: AbortSignal): Promise<N>;

  /** Whether close can cancel a driver-owned opening probe. */
  protected readonly canAbortOpen: boolean = false;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Runs one statement. */
  protected abstract run<R>(native: N, sql: string, params?: SqlParams): Promise<SqlResult<R>>;
  /**
   * Begins a transaction on one connection of the pool, with the isolation level and the read-only
   * mode of the options; a driver without it runs no transactions.
   * @throws {DeveloperError} `leyyo.sql.unsupported-transaction` for options the database has not.
   */
  protected begin?(native: N, options: SqlTransactionOptions): Promise<SqlNativeTransaction>;

  /**
   * Whether the connection opens at start when `SQL_EAGER` does not say: its own `eager`, else the
   * driver's `static defaultEager`. A driver whose connections must open at start in some setups
   * (Oracle's thick mode, which loads Instant Client once per process) overrides it.
   */
  protected eagerOf(options: O): boolean {
    return (
      (options as { readonly eager?: boolean }).eager ??
      (this.constructor as { defaultEager?: boolean }).defaultEager === true
    );
  }

  /**
   * The rows of a select as they come; by default read whole through `run`. A driver whose library
   * reads rows as they come overrides it.
   * @yields {R} Each row.
   */
  protected async *streamRows<R>(native: N, sql: string, params?: SqlParams): AsyncGenerator<R> {
    yield* (await this.run<R>(native, sql, params)).rows;
  }

  /**
   * The developer error of transaction options the database has not: `what` names the option,
   * `advice` says what the code does instead (it ends the `fix` param).
   */
  protected unsupported(what: string, advice: string): DeveloperError {
    return new DeveloperError(
      'leyyo.sql.unsupported-transaction',
      `${this.tech} (${this.name}) has no ${what}`,
      {
        connection: this.name,
        driver: this.tech,
        hint: 'A transaction option the database has not would be ignored, so the transaction would not be what the code asks for.',
        fix: `Change the call so ${this.tech} can run it as asked: ${advice}`,
      },
    );
  }
  /** The error class of a library error; `undefined` for `SqlDatabaseError`. */
  protected abstract errorClassOf(e: unknown): SqlErrorClass | undefined;
}
