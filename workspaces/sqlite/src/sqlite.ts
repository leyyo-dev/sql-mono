import { DatabaseSync, type DatabaseSyncOptions, type SQLInputValue } from 'node:sqlite';
import { logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabase,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlFileOptions,
  type SqlParams,
  type SqlResult,
  type SqlSetupOptions,
} from '@leyyo/sql';

/** Options a SQLite setup collects, by setup method. */
export interface SqliteSetupOptions extends SqlSetupOptions<SqlFileOptions> {
  readonly sqlite?: DatabaseSyncOptions;
}

/** The setup of `SqliteDatabase`: `.sql({ file })`, `.sqlite(...)`, `.attach()`. */
export class SqliteSetup extends SqlSetup<SqliteDatabase, SqlFileOptions, SqliteSetupOptions> {
  /**
   * The options of `node:sqlite` (`timeout`, `enableForeignKeyConstraints`, ...); `readOnly`
   * comes from `.sql(...)` and is overridden.
   */
  sqlite(options: DatabaseSyncOptions): this {
    return this.set('sqlite', options);
  }
}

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

/**
 * A SQLite database in a file or in memory, on the built-in `node:sqlite`:
 * `SqliteDatabase.create('cache').sql({ file: './data/cache.db' }).attach()`. Parameters are
 * `?` (an array) or `:name` (an object). Statements run synchronously in the process.
 */
export class SqliteDatabase extends SqlDatabase<DatabaseSync> {
  private readonly _file: SqlFileOptions;
  private readonly _options: DatabaseSyncOptions;

  /** The setup of a SQLite database. */
  static create(name?: string): SqliteSetup {
    return new SqliteSetup(name, (o, n) => new SqliteDatabase(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<SqliteSetupOptions>) {
    super('sqlite', name);
    // attach() checks that .sql(...) was called.
    this._file = options.sql ?? { file: ':memory:' };
    this._options = options.sqlite ?? {};
    if (this._options.readOnly !== undefined) {
      logger.named(this).warn('readOnly of .sqlite(...) is overridden by isReadOnly of .sql(...)', {
        database: this.name,
      });
    }
  }

  protected open(): Promise<DatabaseSync> {
    const db = new DatabaseSync(this._file.file, {
      ...this._options,
      readOnly: this._file.isReadOnly ?? false,
    });
    return Promise.resolve(db);
  }

  protected shut(native: DatabaseSync): Promise<void> {
    native.close();
    return Promise.resolve();
  }

  protected run<R>(native: DatabaseSync, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    const statement = native.prepare(sql);
    const named = this._namedOf(params);
    const positional = named === undefined ? ((params ?? []) as SQLInputValue[]) : [];
    if (statement.columns().length > 0) {
      const rows = named === undefined ? statement.all(...positional) : statement.all(named);
      return Promise.resolve({ rows: rows as R[], affected: 0 });
    }
    const { changes } = named === undefined ? statement.run(...positional) : statement.run(named);
    return Promise.resolve({ rows: [], affected: Number(changes) });
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const code = this._codeOf(e);
    if (code === undefined) {
      return undefined;
    }
    if (code === SQLITE_CONSTRAINT_TRIGGER) {
      return SqlRaisedError;
    }
    switch (code & 0xff) {
      case SQLITE_CONSTRAINT:
        return SqlConstraintError;
      case SQLITE_BUSY:
      case SQLITE_LOCKED:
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

  /** The object of named parameters, or `undefined` for positional ones. */
  private _namedOf(params: SqlParams | undefined): Record<string, SQLInputValue> | undefined {
    return params === undefined || Array.isArray(params)
      ? undefined
      : (params as Record<string, SQLInputValue>);
  }

  /** The extended result code of a `node:sqlite` error. */
  private _codeOf(e: unknown): number | undefined {
    if (typeof e !== 'object' || e === null || !('errcode' in e)) {
      return undefined;
    }
    return typeof e.errcode === 'number' ? e.errcode : undefined;
  }
}
