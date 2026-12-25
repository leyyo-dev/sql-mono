import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync, DatabaseSyncOptions, SQLInputValue } from 'node:sqlite';
import { DeveloperError, logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  type SqlErrorClass,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransaction,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SqlSqliteConfig,
  type SqlSqliteOptions,
} from './config/sqlite.config.ts';
import { sqliteFiles } from './sqlite-files.ts';
import { sqliteWriters } from './sqlite-writers.ts';

/**
 * A statement that inserts: `INSERT` or `REPLACE`, after comments and white space. A comment ends at
 * its first end mark in one way only: with `[\s\S]*?` every further comment doubled the time.
 */
const INSERT_STATEMENT = /^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:insert|replace)\b/i;

const log = logger.named('leyyo.sql.SqlSqlite');

/**
 * The setup of `SqlSqlite`: `.configure(...)`, `.native(...)` with the options of `node:sqlite`
 * (`enableForeignKeyConstraints`, ...; `readOnly` comes from `isReadOnly`, `timeout` wins over
 * `busyTimeoutMs`), `.attach()`.
 */
export class SqlSqliteSetup extends SqlSetup<
  SqlSqlite,
  SqlSqliteOptions,
  SqlSqliteOptions,
  DatabaseSyncOptions
> {}

// Primary result codes of SQLite; extended codes keep them in their lowest byte.
const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CANTOPEN = 14;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISMATCH = 20;
const SQLITE_AUTH = 23;
const SQLITE_RANGE = 25;
// RAISE(ABORT | FAIL | ROLLBACK, '...') in a trigger.
const SQLITE_CONSTRAINT_TRIGGER = 1811;
/** The extended codes of a unique constraint, a primary key and a rowid that is taken. */
const SQLITE_DUPLICATES: ReadonlySet<number> = new Set([2067, 1555, 2579]);

/** The columns of a taken key in the message: `UNIQUE constraint failed: users.email`. */
const KEY_COLUMNS = /UNIQUE constraint failed: ((?:[^.,\s]+\.[^,\s]+)(?:, [^.,\s]+\.[^,\s]+)*)$/;
/** The unique index over an expression in the message: `UNIQUE constraint failed: index 'ux_x'`. */
const KEY_INDEX = /UNIQUE constraint failed: index '([^']+)'/;

/** The connection, held for code that runs its statements on it itself. */
export interface SqlSqliteLease {
  /** The `node:sqlite` database. */
  readonly native: DatabaseSync;
  /** Gives the connection back; the statements waiting for it run. A second call does nothing. */
  readonly release: () => void;
}

interface SqliteAcquisitions {
  tail: Promise<void>;
  readonly cancel: Set<() => void>;
  readonly timeoutMs: number;
  /** The real path of the file as SQLite has it (links resolved), none for a database in memory. */
  readonly file: string | undefined;
  readonly isReadOnly: boolean;
  /** Lets the file go (`sqliteFiles`), once it is closed. */
  readonly letGo: () => void;
}

/**
 * A SQLite database in a file or in memory, on the built-in `node:sqlite`:
 * `SqlSqlite.create('cache').configure({ file: './data/cache.db' }).attach()`; with
 * `.configure(SQL_SQLITE_CONFIG)` it reads `SQL_SQLITE_*`. Parameters are `?` (an array) or
 * `:name` (an object). Statements run synchronously in the process, one at a time: a transaction
 * or a stream holds the connection until it ends, and the other statements wait for it.
 */
export class SqlSqlite extends SqlBase<DatabaseSync, SqlSqliteOptions> {
  private readonly _library: DatabaseSyncOptions;
  private readonly _acquisitions = new WeakMap<DatabaseSync, SqliteAcquisitions>();
  /** Set in the work of a transaction while it holds the connection. */
  private readonly _transactions = new AsyncLocalStorage<{ isHeld: boolean }>();

  /** The setup of a SQLite database. */
  static create(name?: string): SqlSqliteSetup {
    return new SqlSqliteSetup(
      name,
      (settings, n, library) => new SqlSqlite(n, settings, library),
      SqlSqliteConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlSqliteOptions, SqlSqliteOptions>,
    library: DatabaseSyncOptions | undefined,
  ) {
    super('sqlite', name, settings, library);
    this._library = library ?? {};
    if (this._library.readOnly !== undefined) {
      log.warn('readOnly of .native(...) is overridden by isReadOnly', {
        connection: this.name,
        driver: this.tech,
      });
    }
  }

  /**
   * Opens the file.
   * @throws {DeveloperError} `leyyo.sql.sqlite.second-library` when another copy of SQLite (the one
   * of an ORM) has it open in this process, `leyyo.sql.sqlite.second-library-refused` when both only
   * read it and none says why.
   */
  protected async open(options: SqlSqliteOptions): Promise<DatabaseSync> {
    // Loaded on the first open: an application whose connection never opens never loads it.
    const { DatabaseSync } = await import('node:sqlite');
    const letGo = sqliteFiles.hold(sqliteFiles.connectionOf(this.name, options));
    let native: DatabaseSync;
    try {
      native = new DatabaseSync(options.file, {
        ...this._library,
        timeout: this._library.timeout ?? options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS,
        readOnly: options.isReadOnly ?? false,
      });
    } catch (e) {
      letGo();
      throw e;
    }
    this._acquisitions.set(native, {
      tail: Promise.resolve(),
      cancel: new Set(),
      timeoutMs: options.acquireTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.fileAcquireMs,
      file: native.location() ?? undefined,
      isReadOnly: options.isReadOnly ?? false,
      letGo,
    });
    return native;
  }

  protected shut(native: DatabaseSync): Promise<void> {
    const acquisitions = this._acquisitions.get(native);
    this._acquisitions.delete(native);
    for (const cancel of acquisitions?.cancel ?? []) {
      cancel();
    }
    native.close();
    acquisitions?.letGo();
    if (acquisitions?.file !== undefined) {
      sqliteWriters.end(acquisitions.file, native);
    }
    return Promise.resolve();
  }

  protected async run<R>(
    native: DatabaseSync,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const release = await this._acquire(native);
    try {
      return this._unlocked(native, 'execute', () => this._now<R>(native, sql, params));
    } finally {
      release();
    }
  }

  /**
   * Holds the connection for code that runs its statements on `native` itself (a knex of
   * `@leyyo/sql-knex`): the statements, streams and transactions of this connection wait until
   * `release()`, so they never run inside a transaction of that code. Release it in a `finally`.
   * @throws {DeveloperError} `leyyo.sql.not-open` while the connection is closed.
   */
  async lease(): Promise<SqlSqliteLease> {
    const native = this.native;
    const release = await this._acquire(native);
    let isReleased = false;
    return {
      native,
      release: () => {
        if (!isReleased) {
          isReleased = true;
          release();
        }
      },
    };
  }

  /**
   * Runs `work` in a transaction that holds the connection; see `SqlBase.transaction`. It takes the
   * write lock of the file when it starts (`BEGIN IMMEDIATE`), waiting for it at most
   * `busyTimeoutMs`, so no statement of the work can fail for a lock later. Say `isReadOnly: true`
   * for one that only reads: it takes no write lock and runs beside a writer.
   * @throws {DeveloperError} `leyyo.sql.sqlite.statement-in-transaction` when the work runs a
   * statement, a stream, a lease or a transaction of the connection itself instead of `tx`: it
   * would wait for the transaction, which waits for it.
   * @throws {DeveloperError} `leyyo.sql.sqlite.second-connection` while another connection of this
   * process writes the file.
   */
  override async transaction<T>(
    work: (tx: SqlTransaction) => Promise<T>,
    options?: SqlTransactionOptions,
  ): Promise<T> {
    // `begin` marks it once it holds the connection, the end of the transaction unmarks it.
    const held = { isHeld: false };
    try {
      return await this._transactions.run(held, () => super.transaction(work, options));
    } finally {
      held.isHeld = false;
    }
  }

  /**
   * The `DatabaseSync` of `node:sqlite` while a transaction of this connection is open, or
   * `undefined` outside one. SQLite has one connection, so it is the same object as `native`; what
   * differs is that the transaction holds it: a statement run on it now runs in the transaction,
   * at once, without waiting for the connection.
   * The caller runs statements on it and never commits, rolls back, releases or keeps it (the
   * rules of `SqlBase.activeNative`). Never `exec` a `BEGIN`, `COMMIT` or `ROLLBACK` on it (a savepoint
   * of its own is fine), and never `close()` it.
   */
  override activeNative(candidate?: object): DatabaseSync | undefined {
    return super.activeNative(candidate) as DatabaseSync | undefined;
  }

  /**
   * A transaction that holds the connection until it ends. SQLite always runs serializable, the
   * strongest level, whatever the options ask; a read-only one turns `query_only` on for its time.
   * Any other takes the write lock at once: SQLite refuses to wait for it after a read of the same
   * transaction (another writer may have changed what it read), whatever the busy timeout.
   */
  protected override async begin(
    native: DatabaseSync,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const release = await this._acquire(native);
    const held = this._transactions.getStore();
    const { file, isReadOnly = false } = this._acquisitions.get(native) ?? {};
    const isWriter = !isReadOnly && options.isReadOnly !== true;
    try {
      this._unlocked(native, 'transaction', () => {
        native.exec(isWriter ? 'BEGIN IMMEDIATE' : 'BEGIN');
      });
      if (options.isReadOnly === true) {
        native.exec('PRAGMA query_only = ON');
      }
    } catch (e) {
      release();
      throw e;
    }
    if (held !== undefined) {
      held.isHeld = true;
    }
    if (isWriter && file !== undefined) {
      sqliteWriters.start(file, native, this.name);
    }
    let isEnded = false;
    // Gives the connection back once: after the commit, or after the rollback.
    const finish = (): void => {
      if (isEnded) {
        return;
      }
      isEnded = true;
      if (file !== undefined) {
        sqliteWriters.end(file, native);
      }
      try {
        if (options.isReadOnly === true) {
          native.exec('PRAGMA query_only = OFF');
        }
      } finally {
        if (held !== undefined) {
          held.isHeld = false;
        }
        release();
      }
    };
    return {
      native,
      run: <R>(sql: string, params?: SqlParams) =>
        Promise.resolve().then(() => this._now<R>(native, sql, params)),
      stream: <R>(sql: string, params?: SqlParams) => this._iterate<R>(native, sql, params),
      // A COMMIT SQLite refuses (a deferred foreign key, a busy file) leaves the transaction
      // open: the connection stays held until the rollback that follows ends it, so no statement
      // of another caller runs inside the transaction and is lost with it.
      // A throw of the executor rejects the promise.
      commit: () =>
        new Promise<void>((resolve) => {
          native.exec('COMMIT');
          finish();
          resolve();
        }),
      rollback: () =>
        new Promise<void>((resolve) => {
          try {
            // A transaction SQLite ended by itself (a full disk, an I/O error) has nothing to
            // roll back.
            if (native.isTransaction) {
              native.exec('ROLLBACK');
            }
          } finally {
            finish();
          }
          resolve();
        }),
    };
  }

  /**
   * The rows one at a time (`iterate` of the statement), holding the connection until the end.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: DatabaseSync,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const release = await this._acquire(native);
    try {
      yield* this._iterate<R>(native, sql, params);
    } finally {
      release();
    }
  }

  /**
   * The rows of a statement one at a time.
   * @yields {R} Each row.
   */
  private async *_iterate<R>(
    native: DatabaseSync,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const statement = native.prepare(sql);
    const named = this._namedOf(params);
    const rows =
      named === undefined
        ? statement.iterate(...((params ?? []) as SQLInputValue[]))
        : statement.iterate(named);
    for (const row of rows) {
      yield await Promise.resolve(row as R);
    }
  }

  /**
   * Waits for the connection, at most `acquireTimeoutMs` (60 s by default); the function frees it
   * again. A caller that gave up keeps its place in the queue and passes its turn on at once, so
   * the callers behind it still get the connection.
   * @throws {SqlTimeoutError} when the connection was held longer than the timeout (a transaction,
   * a stream or a lease that does not end).
   * @throws {DeveloperError} `leyyo.sql.sqlite.statement-in-transaction` inside the work of a
   * transaction of this connection, which would wait for itself.
   */
  private async _acquire(native: DatabaseSync): Promise<() => void> {
    if (this._transactions.getStore()?.isHeld === true) {
      throw new DeveloperError(
        'leyyo.sql.sqlite.statement-in-transaction',
        `A statement of ${this.name} ran on the connection inside its own transaction`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A SQLite transaction holds the connection until its work ends; a statement that leaves it inside the work (requires-new, not-supported) would wait for it forever.',
          fix: 'Let the statement join the transaction (propagation required or supports), or run it after the transaction ended.',
        },
      );
    }
    const unavailable = (): SqlUnavailableError =>
      new SqlUnavailableError({ connection: this.name, driver: this.tech, op: 'acquire' });
    const acquisitions = this._acquisitions.get(native);
    if (acquisitions === undefined) {
      throw unavailable();
    }
    const { promise: next, resolve } = Promise.withResolvers<undefined>();
    const release = (): void => {
      resolve(undefined);
    };
    const previous = acquisitions.tail;
    acquisitions.tail = previous.then(() => next);
    const { promise: interrupted, reject } = Promise.withResolvers<never>();
    const cancel = (): void => {
      reject(unavailable());
    };
    acquisitions.cancel.add(cancel);
    const { timeoutMs } = acquisitions;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          reject(
            new SqlTimeoutError(
              `SQL database ${this.name} was held by another statement, transaction, stream or lease for ${String(timeoutMs)} ms`,
              {
                connection: this.name,
                driver: this.tech,
                op: 'acquire',
                acquireTimeoutMs: timeoutMs,
              },
            ),
          );
        }, timeoutMs);
      }
      await Promise.race([previous, interrupted]);
      if (!this._acquisitions.has(native)) {
        throw unavailable();
      }
    } catch (e) {
      release();
      throw e;
    } finally {
      acquisitions.cancel.delete(cancel);
      clearTimeout(timer);
    }
    return release;
  }

  /**
   * Runs `work`, which may need a lock of the file. While another connection of this process holds
   * the write lock, SQLite would wait on the thread that connection needs to end its transaction:
   * the process would freeze for the whole busy timeout and fail then. So the work does not wait
   * there; a read that needs no lock still runs.
   * @throws {DeveloperError} `leyyo.sql.sqlite.second-connection` when the work needs that lock.
   */
  private _unlocked<T>(native: DatabaseSync, op: string, work: () => T): T {
    const file = this._acquisitions.get(native)?.file;
    const writer = file === undefined ? undefined : sqliteWriters.otherOf(file, native);
    if (writer === undefined) {
      return work();
    }
    // Asked, not taken from the options: a `PRAGMA busy_timeout` of the application may have set it.
    const timeout = Number(native.prepare('PRAGMA busy_timeout').get()?.['timeout'] ?? 0);
    native.exec('PRAGMA busy_timeout = 0');
    try {
      return work();
    } catch (e) {
      if (this.errorClassOf(e) !== SqlTimeoutError) {
        throw e;
      }
      throw new DeveloperError(
        'leyyo.sql.sqlite.second-connection',
        `${this.name} needs the lock of a SQLite file that ${writer}, another connection of this process, is writing`,
        {
          connection: this.name,
          driver: this.tech,
          op,
          writer,
          hint: 'SQLite waits for a lock on the thread, and the transaction that holds it needs the thread to end: waiting would freeze the process for busyTimeoutMs and fail then.',
          fix: `Use one connection per file in a process (its statements queue without blocking): run this on ${writer}. A transaction that only reads takes no write lock with { isReadOnly: true }.`,
        },
      );
    } finally {
      native.exec(`PRAGMA busy_timeout = ${String(timeout)}`);
    }
  }

  /** One statement, now. */
  private _now<R>(native: DatabaseSync, sql: string, params?: SqlParams): SqlResult<R> {
    const statement = native.prepare(sql);
    const named = this._namedOf(params);
    const positional = named === undefined ? ((params ?? []) as SQLInputValue[]) : [];
    if (statement.columns().length > 0) {
      const rows = named === undefined ? statement.all(...positional) : statement.all(named);
      return { rows: rows as R[], affected: 0 };
    }
    const { changes, lastInsertRowid } =
      named === undefined ? statement.run(...positional) : statement.run(named);
    // The connection keeps its last rowid across statements: only an insert that wrote tells it.
    const isInsert = changes > 0 && INSERT_STATEMENT.test(sql);
    return {
      rows: [],
      affected: Number(changes),
      ...(isInsert ? { insertId: lastInsertRowid } : {}),
    };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const errcode = this.fieldOf(e, 'errcode');
    const code = typeof errcode === 'number' ? errcode : undefined;
    if (code === undefined) {
      return undefined;
    }
    if (code === SQLITE_CONSTRAINT_TRIGGER) {
      return SqlRaisedError;
    }
    switch (code & 0xff) {
      case SQLITE_CONSTRAINT:
        // not null, foreign key and check are the others
        return SQLITE_DUPLICATES.has(code) ? SqlDuplicateError : SqlIntegrityError;
      case SQLITE_BUSY:
      case SQLITE_LOCKED:
        // the busy timeout ran out while another connection held the lock
        return SqlTimeoutError;
      case SQLITE_CANTOPEN:
        return SqlUnavailableError;
      case SQLITE_AUTH:
        return SqlAuthenticationError;
      case SQLITE_ERROR:
      case SQLITE_MISMATCH:
      case SQLITE_RANGE:
        return SqlQueryError;
      default:
        return undefined;
    }
  }

  /** The unique index of a taken key over an expression: `UNIQUE constraint failed: index 'ux_x'`. */
  protected override constraintOf(e: unknown): string | undefined {
    return e instanceof Error && this.isConstraintFailure(e)
      ? KEY_INDEX.exec(e.message)?.[1]
      : undefined;
  }

  /** The table of a taken key: `UNIQUE constraint failed: users.email` gives `users`. */
  protected override tableOf(e: unknown): string | undefined {
    return this._columnsOf(e)?.[0]?.table;
  }

  /** The columns of a taken key: `UNIQUE constraint failed: users.org, users.email`. */
  protected override fieldsOf(e: unknown): readonly string[] | undefined {
    return this._columnsOf(e)?.map((i) => i.column);
  }

  /** The table and the column of each part of the message of a taken key. */
  private _columnsOf(e: unknown): { table: string; column: string }[] | undefined {
    const list = e instanceof Error ? KEY_COLUMNS.exec(e.message)?.[1] : undefined;
    if (list === undefined) {
      return undefined;
    }
    const parts = list.split(', ').map((i) => /^([^.]+)\.(.+)$/.exec(i.trim()));
    return parts.every((i): i is RegExpExecArray => i !== null)
      ? parts.map((i) => ({ table: i[1] ?? '', column: i[2] ?? '' }))
      : undefined;
  }

  /** The object of named parameters, or `undefined` for positional ones. */
  private _namedOf(params: SqlParams | undefined): Record<string, SQLInputValue> | undefined {
    return params === undefined || Array.isArray(params)
      ? undefined
      : (params as Record<string, SQLInputValue>);
  }
}
