import { createRequire } from 'node:module';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Knex } from 'knex';

/** What knex hands a client to run: a compiled statement, filled with its answer. */
interface KnexQueryObject {
  readonly sql: string;
  readonly bindings?: readonly unknown[];
  readonly options?: { readonly safeIntegers?: unknown };
  response?: unknown;
  context?: { readonly lastID: number | bigint; readonly changes: number | bigint };
}

// The better-sqlite3 client of knex: its dialect, compilers and transactions are SQLite's. The
// package has no exports map, so its own module is required by path.
const requireDialect = createRequire(import.meta.url);
const BetterSqlite3Client = requireDialect(
  'knex/lib/dialects/better-sqlite3',
) as typeof Knex.Client;

/** What is used here of the transaction of knex's SQLite dialects. */
type KnexSqliteTransactionClass = new (...args: readonly unknown[]) => {
  /** `readOnly` of knex's transaction config. */
  readonly readOnly?: boolean;
  query(connection: unknown, sql: string, status?: number, value?: unknown): Promise<unknown>;
};
const SqliteTransaction = requireDialect(
  'knex/lib/dialects/sqlite3/execution/sqlite-transaction',
) as KnexSqliteTransactionClass;

/**
 * knex's SQLite transaction, started as those of `@leyyo/sql-sqlite`: with the write lock
 * (`BEGIN IMMEDIATE`) unless it is `readOnly`, so a write after a read never fails at once for
 * another writer.
 */
class ImmediateTransaction extends SqliteTransaction {
  override query(
    connection: unknown,
    sql: string,
    status?: number,
    value?: unknown,
  ): Promise<unknown> {
    const isWriter = sql === 'BEGIN;' && this.readOnly !== true;
    return super.query(connection, isWriter ? 'BEGIN IMMEDIATE;' : sql, status, value);
  }
}

/**
 * The knex client of `node:sqlite`, on the database of a `SqlSqlite` connection: knex's SQLite
 * dialect, with the statements run through `node:sqlite` instead of better-sqlite3. It never opens
 * a database; the connection lends its own (`connectionPool`). `useNullAsDefault` is on unless
 * `.native(...)` says otherwise.
 */
export class SqlKnexSqliteClient extends BetterSqlite3Client {
  /** Takes knex's config. */
  constructor(config: Knex.Config) {
    super({ useNullAsDefault: true, ...config });
  }

  /** Nothing to load: `node:sqlite` is built in and the connection lends the database. */
  _driver(): object {
    return {};
  }

  /** A transaction that starts with the write lock, unless it is `readOnly`. */
  override transaction(container: unknown, config: unknown, outerTx: unknown): Knex.Transaction {
    return new ImmediateTransaction(
      this,
      container,
      config,
      outerTx,
    ) as unknown as Knex.Transaction;
  }

  /**
   * Runs a statement: the rows of one that returns rows, else the changes and the last row id.
   * `node:sqlite` is synchronous; a failing statement still rejects, so knex adds the SQL to its
   * message.
   */
  _query(connection: DatabaseSync, obj: KnexQueryObject): Promise<KnexQueryObject> {
    return Promise.resolve().then(() => this._run(connection, obj));
  }

  /** Runs a statement now. */
  private _run(connection: DatabaseSync, obj: KnexQueryObject): KnexQueryObject {
    const statement = connection.prepare(obj.sql);
    const safeIntegers = obj.options?.safeIntegers;
    if (typeof safeIntegers === 'boolean') {
      statement.setReadBigInts(safeIntegers);
    }
    const values = this._valuesOf(obj.bindings);
    if (statement.columns().length > 0) {
      obj.response = statement.all(...values);
      return obj;
    }
    const result = statement.run(...values);
    obj.response = result;
    obj.context = { lastID: result.lastInsertRowid, changes: result.changes };
    return obj;
  }

  /** The bindings as `node:sqlite` takes them: dates as milliseconds, booleans as 0 and 1. */
  private _valuesOf(bindings: readonly unknown[] | undefined): SQLInputValue[] {
    return (bindings ?? []).map((i) => {
      if (i instanceof Date) {
        return i.valueOf();
      }
      if (typeof i === 'boolean') {
        return Number(i);
      }
      return i as SQLInputValue;
    });
  }
}
