import type { SqlBase } from '@leyyo/sql';
import {
  CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type TransactionSettings,
} from 'kysely';

/** The savepoints of Kysely transactions that joined a transaction of a leyyo connection. */
let savepoints = 0;

/**
 * A dialect whose statements join the open transaction of the leyyo connection (`@Transactional`,
 * `database.transaction(...)`): the dialect of the type, with a driver that follows the
 * transaction of the running call. The type's pool gives the client that holds the transaction
 * (`database.activeNative()`) while one is open, so the type says it joins
 * (`SqlKyselyTypeEntry.isJoining`).
 */
export class SqlKyselyJoinDialect implements Dialect {
  private readonly _dialect: Dialect;
  private readonly _database: SqlBase;

  /** Takes the dialect of the type and the leyyo connection it runs on. */
  constructor(dialect: Dialect, database: SqlBase) {
    this._dialect = dialect;
    this._database = database;
  }

  /** The driver of the type, following the open transaction of the running call. */
  createDriver(): Driver {
    const driver = this._dialect.createDriver();
    const joining: Driver = new SqlKyselyJoinDriver(driver, this._database);
    // Kysely's own savepoints (controlled transactions) stay the driver's, where it has them.
    if (driver.savepoint !== undefined) {
      joining.savepoint = driver.savepoint.bind(driver);
    }
    if (driver.rollbackToSavepoint !== undefined) {
      joining.rollbackToSavepoint = driver.rollbackToSavepoint.bind(driver);
    }
    if (driver.releaseSavepoint !== undefined) {
      joining.releaseSavepoint = driver.releaseSavepoint.bind(driver);
    }
    return joining;
  }

  /** The query compiler of the type. */
  createQueryCompiler(): QueryCompiler {
    return this._dialect.createQueryCompiler();
  }

  /** The adapter of the type. */
  createAdapter(): DialectAdapter {
    return this._dialect.createAdapter();
  }

  /** The introspector of the type. */
  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    return this._dialect.createIntrospector(db);
  }
}

/**
 * The driver of a type inside an open transaction of the leyyo connection: the connection Kysely
 * acquires is the transaction's client, which is only borrowed (never released here), and a Kysely
 * transaction on it is a savepoint of the open one, since a `begin` cannot run inside it and a
 * `commit` would end it. A throw undoes only the statements of the Kysely transaction; the
 * isolation and access mode stay those of the open transaction. Outside one, the driver of the
 * type runs as it is.
 */
class SqlKyselyJoinDriver implements Driver {
  private readonly _driver: Driver;
  private readonly _database: SqlBase;
  /**
   * The borrowed connections, each with the savepoints of the Kysely transactions open on it and how
   * often it is borrowed now: queries side by side in one transaction share it.
   */
  private readonly _joined = new Map<DatabaseConnection, { open: string[]; borrowed: number }>();

  constructor(driver: Driver, database: SqlBase) {
    this._driver = driver;
    this._database = database;
  }

  init(...args: Parameters<Driver['init']>): Promise<void> {
    return this._driver.init(...args);
  }

  async acquireConnection(
    ...args: Parameters<Driver['acquireConnection']>
  ): Promise<DatabaseConnection> {
    // Read before the pool is asked: the pool reads it in the same call.
    const isJoined = this._database.activeNative() !== undefined;
    const connection = await this._driver.acquireConnection(...args);
    if (isJoined) {
      const state = this._joined.get(connection) ?? { open: [], borrowed: 0 };
      state.borrowed += 1;
      this._joined.set(connection, state);
    }
    return connection;
  }

  async beginTransaction(
    connection: DatabaseConnection,
    settings: TransactionSettings,
  ): Promise<void> {
    const open = this._joined.get(connection)?.open;
    if (open === undefined) {
      return this._driver.beginTransaction(connection, settings);
    }
    savepoints += 1;
    const name = `leyyo_kysely_${String(savepoints)}`;
    await connection.executeQuery(CompiledQuery.raw(`savepoint ${name}`));
    open.push(name);
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    const name = this._joined.get(connection)?.open.pop();
    if (name === undefined) {
      return this._driver.commitTransaction(connection);
    }
    await connection.executeQuery(CompiledQuery.raw(`release savepoint ${name}`));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    const name = this._joined.get(connection)?.open.pop();
    if (name === undefined) {
      return this._driver.rollbackTransaction(connection);
    }
    await connection.executeQuery(CompiledQuery.raw(`rollback to savepoint ${name}`));
    await connection.executeQuery(CompiledQuery.raw(`release savepoint ${name}`));
  }

  releaseConnection(
    connection: DatabaseConnection,
    ...rest: Parameters<Driver['releaseConnection']> extends [unknown, ...infer R] ? R : never
  ): Promise<void> {
    const state = this._joined.get(connection);
    if (state === undefined) {
      return this._driver.releaseConnection(connection, ...rest);
    }
    // Borrowed from the transaction, which gives its client back itself.
    state.borrowed -= 1;
    if (state.borrowed === 0) {
      this._joined.delete(connection);
    }
    return Promise.resolve();
  }

  destroy(...args: Parameters<Driver['destroy']>): Promise<void> {
    return this._driver.destroy(...args);
  }
}
