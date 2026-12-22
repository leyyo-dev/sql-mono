import { testResets } from '@leyyo/core';
import {
  SqlLayerItemBase,
  SqlLayerPool,
  SqlLayerSetup,
  SqlUnavailableError,
  type SqlLayerGiven,
  type SqlLayerPoolLeyyo,
  type SqlResult,
} from '@leyyo/sql';
import knex, { type Knex } from 'knex';
import {
  sqlKnexTypes,
  type SqlKnexTypeEntry,
  type SqlKnexType,
  type SqlKnexTypes,
} from './registry.ts';
import { boundedClientOf } from './bounded-client.ts';
import { KNEX_SPEC } from './spec.ts';

/** What `.native(...)` takes: knex's own config, without what the SQL connection owns. */
export type SqlKnexNative = Omit<Knex.Config, 'connection' | 'connectionPool' | 'pool'>;

/** What `execute` runs: a query, a raw statement or a schema change of the knex. */
export type SqlKnexQuery = Knex.QueryBuilder | Knex.Raw | Knex.SchemaBuilder;

/** External-pool operations of a Knex client. */
interface ExternalPoolClient {
  acquireConnection(): Promise<object>;
  releaseConnection(connection: object): Promise<void>;
  destroy(callback?: () => void): Promise<void>;
}

function preserveExternalPoolOnDestroy(
  client: ExternalPoolClient,
  connection: string,
  driver: string,
): void {
  const acquire = client.acquireConnection.bind(client);
  const unavailable = (): SqlUnavailableError =>
    new SqlUnavailableError({ connection, driver, op: 'acquire' });
  let isDestroyed = false;
  const assertOpen = (): void => {
    if (isDestroyed) {
      throw unavailable();
    }
  };
  // Knex's destroy drops its pool reference, which outstanding queries and transactions still
  // need to release their connections. Keep that reference and close admission instead.
  client.destroy = async (callback) => {
    isDestroyed = true;
    callback?.();
    return Promise.resolve();
  };
  client.acquireConnection = async () => {
    assertOpen();
    const connection = await acquire();
    if (isDestroyed) {
      await client.releaseConnection(connection);
      throw unavailable();
    }
    return connection;
  };
}

/** The members of a knex client the joining replaces. */
interface JoiningClient {
  acquireConnection(): Promise<object>;
  releaseConnection(connection: object): Promise<void>;
  transaction(container: unknown, config?: unknown, outerTx?: unknown): unknown;
}

/**
 * Makes a knex join the open transaction of its leyyo connection (`@Transactional`,
 * `database.transaction(...)`): while one is open, the connection knex acquires is the one the
 * transaction holds (`held`, read at every acquire), borrowed and never given back to the pool
 * here, so the statements of the knex commit and roll back with the transaction. A knex
 * transaction begun inside it is a savepoint of it, as knex's own nested transactions are (a
 * `BEGIN` cannot run inside it and a `COMMIT` would end it): a throw or `trx.rollback()` undoes
 * only its statements, and the isolation level stays that of the open transaction. Outside one,
 * knex runs as it is.
 */
function joinTransactions(client: JoiningClient, held: () => object | undefined): void {
  const acquire = client.acquireConnection.bind(client);
  const release = client.releaseConnection.bind(client);
  // The method of the client's class: a joined transaction runs it on a client that says it is in
  // a transaction already.
  const own = Object.getPrototypeOf(client) as JoiningClient;
  // How often each connection is borrowed now; a borrowed one is the transaction's to give back.
  const borrowed = new Map<object, number>();
  client.acquireConnection = () => {
    const connection = held();
    if (connection === undefined) {
      return acquire();
    }
    borrowed.set(connection, (borrowed.get(connection) ?? 0) + 1);
    return Promise.resolve(connection);
  };
  client.releaseConnection = (connection) => {
    const count = borrowed.get(connection);
    if (count === undefined) {
      return release(connection);
    }
    if (count === 1) {
      borrowed.delete(connection);
    } else {
      borrowed.set(connection, count - 1);
    }
    return Promise.resolve();
  };
  client.transaction = (container, config, outerTx) => {
    if (outerTx !== undefined && outerTx !== null) {
      return own.transaction.call(client, container, config, outerTx);
    }
    if (held() === undefined) {
      return own.transaction.call(client, container, config, outerTx);
    }
    // `transacting` makes knex open a savepoint instead of a transaction, and release or roll
    // back to it at the end. An outer transaction that never completes stands for the open one:
    // with it the dialects that name their savepoints (MSSQL) name this one, so its rollback
    // goes back to the savepoint, not to the start of the open transaction.
    const joined = Object.create(client, { transacting: { value: true } }) as JoiningClient;
    const outer = { _lastChild: Promise.resolve(), isCompleted: (): boolean => false };
    return own.transaction.call(joined, container, config, outer);
  };
}

/** The pool of the knexes, with the methods the package uses itself; not exported from the package. */
class SqlKnexPoolImpl extends SqlLayerPool<SqlKnex> implements SqlKnexPool {
  constructor() {
    super(KNEX_SPEC);
  }
}

/** The knexes of the process, by name. */
export interface SqlKnexPool {
  /**
   * The knex of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.sql.knex.not-found` when there is none.
   */
  get(name?: string): SqlKnex;
  /** The knex of the name, or `undefined`. */
  find(name?: string): SqlKnex | undefined;
  /** Every knex, in the order they were attached. */
  list(): SqlKnex[];
  /** Only for tests: forgets every knex and setup. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: SqlLayerPoolLeyyo<SqlKnex>;
}

/** The knexes of the process: `knexes.get('reports')`. */
export const knexes: SqlKnexPool = new SqlKnexPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql-knex.knexes', () => {
  knexes.$testReset();
});

/** What `.configure(...)` was given: the database type and its options, if any. */
type SqlKnexGiven = SqlLayerGiven<SqlKnexTypeEntry>;

/**
 * The setup of a knex: `.configure(type, options?)` (required), `.native(...)` (optional),
 * `.attach()`. Each method is called at most once; a setup is attached once, and one never
 * attached stops the start. `.configure('postgres')` without options reads `SQL_POSTGRES_*` at
 * bootstrap (a knex named `reports` `SQL_POSTGRES_REPORTS_*`); `.native(...)` takes knex's own
 * config (`wrapIdentifier`, `postProcessResponse`, `searchPath`, `debug`, ...), the client comes
 * from the database type unless it is given there. Its errors are `leyyo.sql.knex.unknown-type`,
 * `.repeated-option`, `.attached`, `.missing-options` and `.duplicate-name`.
 */
export class SqlKnexSetup extends SqlLayerSetup<
  SqlKnexTypes,
  SqlKnexTypeEntry,
  SqlKnexNative,
  SqlKnex
> {
  /** Takes the name given to `create`. */
  constructor(name: string | undefined) {
    super(name, {
      spec: KNEX_SPEC,
      pool: knexes,
      types: sqlKnexTypes,
      create: (itemName, given, native) => new SqlKnex(itemName, given, native ?? {}),
    });
  }
}

/**
 * Knex on a SQL database of a type: `SqlKnex.create().configure('postgres').attach()`. At
 * bootstrap it loads the type's driver and opens a connection of its own with it, or shares the
 * connection of an attached one with the same parameters. `native` runs its queries on the
 * connection (`await kx.native('users')`, transactions, streams): on the pool of PostgreSQL, MySQL
 * and Oracle, on the tedious connections of the MSSQL pool, on the one database of SQLite.
 * `execute` runs a query on every type, through the connection's `execute`, with its error
 * classes.
 */
export class SqlKnex extends SqlLayerItemBase<SqlKnexTypeEntry, SqlKnexNative> {
  private _native: Knex | undefined;

  /** The setup of a knex. */
  static create(name?: string): SqlKnexSetup {
    return new SqlKnexSetup(name);
  }

  /**
   * The setup of the knex `main`, configured: `SqlKnex.configure('postgres')`. The steps after it
   * chain; `.attach()` is optional, else it is attached when the application starts.
   */
  static configure<T extends SqlKnexType>(type: T, options?: SqlKnexTypes[T]): SqlKnexSetup {
    return new SqlKnexSetup(undefined).configure(type, options);
  }

  /** The setup of a knex with a name, configured next: `SqlKnex.named('cache').configure('sqlite')`. */
  static named(name: string): Pick<SqlKnexSetup, 'configure'> {
    const setup = new SqlKnexSetup(name);
    return { configure: (type, options) => setup.configure(type, options) };
  }

  /**
   * Created by `SqlKnexSetup.attach()`; never call it yourself.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  constructor(name: string, given: SqlKnexGiven, options: SqlKnexNative) {
    super(name, given, options, KNEX_SPEC);
  }

  /**
   * The knex instance, created on first use once the connection is open. Inside an open
   * transaction of the connection (`@Transactional`, `database.transaction(...)`) its statements
   * run on that transaction's connection and so commit and
   * roll back with it, and its `transaction` is a savepoint of it.
   * @throws {DeveloperError} `leyyo.sql.knex.not-resolved` before bootstrap,
   * `leyyo.sql.not-open` while the connection is closed.
   * @throws {SqlUnavailableError} while an optional connection it shares is down; it is built once
   * the connection is back.
   */
  get native(): Knex {
    if (this._native === undefined) {
      this.assertUp();
      const database = this.database;
      const entry = this.entry;
      const pool = entry.isPooled
        ? { connectionPool: (entry.poolOf?.(database) ?? database.native) as Knex.ConnectionPool }
        : {};
      const client = this.options.client ?? entry.client;
      const native = knex({
        ...(entry.client === 'better-sqlite3' ? { useNullAsDefault: true } : {}),
        ...this.options,
        // On the connection's pool, with its acquire and statement limits.
        client: entry.isPooled ? boundedClientOf(client, database) : client,
        ...pool,
      });
      const heldOf = entry.heldOf;
      if (entry.isPooled && heldOf !== undefined) {
        const client = native.client as Knex.Client;
        joinTransactions(client, () => heldOf(database, client));
      }
      if (entry.isPooled) {
        preserveExternalPoolOnDestroy(
          native.client as ExternalPoolClient,
          database.name,
          database.tech,
        );
      }
      this._native = native;
    }
    return this._native;
  }

  /** Retires the Knex client and closes the SQL connection when this adapter owns it. */
  override async close(): Promise<void> {
    const native = this._native;
    this._native = undefined;
    try {
      await native?.destroy();
    } finally {
      await super.close();
    }
  }

  /**
   * Runs a query of the knex on the connection, with the connection's error classes: one
   * statement, or the statements of a schema change one after the other (the rows of the last,
   * the sum of the affected rows).
   * @throws {SqlUnavailableError} and the other error classes of `@leyyo/sql`.
   */
  async execute<R = Record<string, unknown>>(query: SqlKnexQuery): Promise<SqlResult<R>> {
    const statements = this._statementsOf(query);
    let rows: R[] = [];
    let affected = 0;
    for (const statement of statements) {
      const result = await this.database.execute<R>(statement.sql, statement.bindings);
      if (statement.isRowCount) {
        // MSSQL: knex ends an update or a delete with `select @@rowcount`, the count as a row.
        const [first] = result.rows;
        rows = [];
        affected += first === undefined ? 0 : Number(Object.values(first as object)[0] ?? 0);
        continue;
      }
      rows = result.rows;
      affected += result.affected;
    }
    return { rows, affected };
  }

  /**
   * The statements of a query in the database's own placeholders, each marked when knex reads its
   * affected rows from the row it returns (`returning: '@@rowcount'` of MSSQL).
   */
  private _statementsOf(query: SqlKnexQuery): (Knex.SqlNative & { isRowCount: boolean })[] {
    const compiled: Knex.Sql | Knex.Sql[] = query.toSQL();
    const list = Array.isArray(compiled) ? compiled : [compiled];
    return list.map((i) => {
      const isRowCount = (i as { returning?: unknown }).returning === '@@rowcount';
      if (typeof i.toNative === 'function') {
        return { ...i.toNative(), isRowCount };
      }
      // Statements of a schema change come without toNative; a raw statement converts them.
      return i.bindings.length === 0
        ? { sql: i.sql, bindings: [], isRowCount }
        : { ...this.native.raw(i.sql, i.bindings).toSQL().toNative(), isRowCount };
    });
  }
}
