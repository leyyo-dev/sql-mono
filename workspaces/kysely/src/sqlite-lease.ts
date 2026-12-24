import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { SqlUnavailableError } from '@leyyo/sql';
import type { SqlSqlite } from '@leyyo/sql-sqlite';
import {
  CompiledQuery,
  SqliteAdapter,
  SqliteDriver,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from 'kysely';

/**
 * Kysely's SQLite dialect on a leyyo SQLite connection, through the connection's queue: every
 * statement and every transaction of Kysely runs on a lease of the connection
 * (`SqlSqlite.lease()`), so a statement or a transaction of the driver, of a knex or of another
 * Kysely instance on the same connection never runs inside a Kysely transaction, and the other
 * way round. Destroying the Kysely instance never closes the connection.
 */
export class SqliteLeaseDialect implements Dialect {
  private readonly _database: SqlSqlite;

  /** Takes the leyyo connection whose queue Kysely runs in. */
  constructor(database: SqlSqlite) {
    this._database = database;
  }

  /** The driver whose connections are leases of the leyyo connection. */
  createDriver(): Driver {
    return new SqliteLeaseDriver(this._database);
  }

  /** Kysely's SQLite query compiler. */
  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }

  /** Kysely's SQLite adapter. */
  createAdapter(): DialectAdapter {
    return new SqliteAdapter();
  }

  /** Kysely's SQLite introspector. */
  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    return new SqliteIntrospector(db);
  }
}

/**
 * Kysely's SQLite driver whose connection is a lease of the leyyo connection: taken when Kysely
 * acquires it (a statement, or a whole transaction) and given back when Kysely releases it. The
 * statements of savepoints, commits and rollbacks are Kysely's own.
 */
class SqliteLeaseDriver extends SqliteDriver {
  private readonly _database: SqlSqlite;
  private readonly _releases = new Map<DatabaseConnection, () => void>();
  private _isDestroyed = false;

  constructor(database: SqlSqlite) {
    // The database of Kysely's own driver is never opened: `init` and `destroy` are replaced.
    super({ database: () => Promise.resolve(undefined as never) });
    this._database = database;
  }

  override init(): Promise<void> {
    return Promise.resolve();
  }

  override async acquireConnection(): Promise<DatabaseConnection> {
    this._assertAvailable();
    // Inside an open transaction of the connection: the database it holds, with nothing to give back.
    const held = this._database.activeNative();
    if (held !== undefined) {
      return new SqliteLeaseConnection(held);
    }
    const lease = await this._database.lease();
    if (this._isDestroyed) {
      lease.release();
      this._assertAvailable();
    }
    const connection = new SqliteLeaseConnection(lease.native);
    this._releases.set(connection, lease.release);
    return connection;
  }

  /**
   * Starts as the transactions of `@leyyo/sql-sqlite`: with the write lock unless the access mode
   * is `read only`, so a write after a read never fails at once for another writer.
   */
  override async beginTransaction(
    connection: DatabaseConnection,
    settings?: TransactionSettings,
  ): Promise<void> {
    const isWriter = settings?.accessMode !== 'read only';
    await connection.executeQuery(CompiledQuery.raw(isWriter ? 'begin immediate' : 'begin'));
  }

  // Kysely's own driver takes no connection; the one given here is the lease to give back.
  override releaseConnection(connection?: DatabaseConnection): Promise<void> {
    if (connection === undefined) {
      return Promise.resolve();
    }
    const release = this._releases.get(connection);
    this._releases.delete(connection);
    release?.();
    return Promise.resolve();
  }

  /** Existing leases stay exclusive until their statement, stream or transaction ends. */
  override destroy(): Promise<void> {
    this._isDestroyed = true;
    return Promise.resolve();
  }

  private _assertAvailable(): void {
    if (this._isDestroyed) {
      throw new SqlUnavailableError({
        connection: this._database.name,
        driver: this._database.tech,
        op: 'acquire',
      });
    }
  }
}

/** A statement of Kysely on the leased `node:sqlite` database. */
class SqliteLeaseConnection implements DatabaseConnection {
  private readonly _native: DatabaseSync;

  constructor(native: DatabaseSync) {
    this._native = native;
  }

  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const statement = this._native.prepare(compiledQuery.sql);
    const args = compiledQuery.parameters as SQLInputValue[];
    if (statement.columns().length > 0) {
      return Promise.resolve({ rows: statement.all(...args) as R[] });
    }
    const { changes, lastInsertRowid } = statement.run(...args);
    return Promise.resolve({
      insertId: BigInt(lastInsertRowid),
      numAffectedRows: BigInt(changes),
      rows: [],
    });
  }

  async *streamQuery<R>(compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    const statement = this._native.prepare(compiledQuery.sql);
    for (const row of statement.iterate(...(compiledQuery.parameters as SQLInputValue[]))) {
      // A row at a time; the lease holds the connection until the stream ends.
      await Promise.resolve();
      yield { rows: [row as R] };
    }
  }
}
