import { attachGuard, container, DeveloperError, Token } from '@leyyo/core';
import { SqlDatabase, sqls, type SqlResult } from '@leyyo/sql';
import knex, { type Knex } from 'knex';

/** The SQL connection a knex is built on: its name in `sqls`, a DI token, or the connection. */
export type SqlKnexRef = string | Token<SqlDatabase> | SqlDatabase;

/** The options of `.knex(...)`: knex's own config, without what the SQL connection owns. */
export type SqlKnexOptions = Omit<Knex.Config, 'connection' | 'connectionPool' | 'pool'>;

/** What `execute` runs: a query, a raw statement or a schema change of the knex. */
export type SqlKnexQuery = Knex.QueryBuilder | Knex.Raw | Knex.SchemaBuilder;

/**
 * The knex client of each driver of `@leyyo/sql`, by its `tech`, with the drivers of
 * leyyo/newsql-mono: CockroachDB and YugabyteDB extend the PostgreSQL driver, TiDB the MySQL one.
 */
const CLIENTS: Readonly<Record<string, string>> = {
  postgres: 'pg',
  mysql: 'mysql2',
  mssql: 'mssql',
  oracle: 'oracledb',
  sqlite: 'better-sqlite3',
  cockroachdb: 'cockroachdb',
  yugabytedb: 'pg',
  tidb: 'mysql2',
};

/**
 * The drivers whose pool knex runs its queries on (a pg `Pool`, a mysql2 `Pool`, an oracledb
 * pool as `native`); on the others it only builds them.
 */
const POOLED = new Set(['postgres', 'mysql', 'oracle', 'cockroachdb', 'yugabytedb', 'tidb']);

/** The pool of the knexes, with the methods the package uses itself; not exported from the package. */
export class SqlKnexPoolImpl implements SqlKnexPool {
  private readonly _knexes = new Map<string, SqlKnex>();
  private readonly _pending = new Set<object>();

  get(name = 'default'): SqlKnex {
    const found = this._knexes.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.sql.knex.not-found', 'No knex of this name', { name });
    }
    return found;
  }

  find(name = 'default'): SqlKnex | undefined {
    return this._knexes.get(name);
  }

  list(): SqlKnex[] {
    return [...this._knexes.values()];
  }

  $testReset(): void {
    this._knexes.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached knex.
   * @throws {DeveloperError} `leyyo.sql.knex.duplicate-name`.
   */
  add(setup: object, item: SqlKnex): void {
    this._pending.delete(setup);
    if (this._knexes.has(item.name)) {
      throw new DeveloperError(
        'leyyo.sql.knex.duplicate-name',
        'A knex of this name is already attached',
        { name: item.name },
      );
    }
    this._knexes.set(item.name, item);
  }

  /**
   * Stops the start when a setup was never attached, and resolves the connection of every knex.
   * @throws {DeveloperError} `leyyo.sql.knex.not-attached` and the errors of `SqlKnex.resolve`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.sql.knex.not-attached',
        'A knex setup was created but never attached',
        { count: this._pending.size },
      );
    }
    for (const item of this._knexes.values()) {
      item.resolve();
    }
  }
}

/** The knexes of the process, by name. */
export interface SqlKnexPool {
  /**
   * The knex of the name (`default` when none is given).
   * @throws {DeveloperError} `leyyo.sql.knex.not-found` when there is none.
   */
  get(name?: string): SqlKnex;
  /** The knex of the name, or `undefined`. */
  find(name?: string): SqlKnex | undefined;
  /** Every knex, in the order they were attached. */
  list(): SqlKnex[];
  /** Only for tests: forgets every knex and setup. */
  $testReset(): void;
}

/** The knexes of the process: `knexes.get('reports')`. */
export const knexes: SqlKnexPool = new SqlKnexPoolImpl();

// The pool with the methods the package uses itself.
const knexPool = knexes as SqlKnexPoolImpl;

/** Options a knex setup collects, by setup method. */
interface SqlKnexSetupOptions {
  readonly database?: SqlKnexRef;
  readonly knex?: SqlKnexOptions;
}

/**
 * The setup of a knex: `.database(ref)`, `.knex(...)`, `.attach()`. Each method is called at most
 * once; a setup is attached once, and one never attached stops the start.
 */
export class SqlKnexSetup {
  private readonly _name: string | undefined;
  private readonly _options: {
    -readonly [K in keyof SqlKnexSetupOptions]: SqlKnexSetupOptions[K];
  } = {};
  private _isUsed = false;

  /** Takes the name given to `create`. */
  constructor(name: string | undefined) {
    this._name = name;
    knexPool.track(this);
  }

  /**
   * The SQL connection the knex runs on: its name in `sqls`, a DI token or the connection itself;
   * resolved at bootstrap, so it may be attached later. Required.
   * @throws {DeveloperError} `leyyo.sql.knex.repeated-option`, `leyyo.sql.knex.attached`.
   */
  database(ref: SqlKnexRef): this {
    return this._set('database', ref);
  }

  /**
   * Knex's own config (`wrapIdentifier`, `postProcessResponse`, `searchPath`, `debug`, ...); the
   * client comes from the connection's driver unless it is given here.
   * @throws {DeveloperError} `leyyo.sql.knex.repeated-option`, `leyyo.sql.knex.attached`.
   */
  knex(options: SqlKnexOptions): this {
    return this._set('knex', options);
  }

  /**
   * Creates the knex and adds it to the pool; its connection is resolved at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.knex.missing-options`
   * without `.database(...)`, `leyyo.sql.knex.attached`, `leyyo.sql.knex.duplicate-name`,
   * `leyyo.sql.invalid-name`.
   */
  attach(): SqlKnex {
    this._assertOpen();
    attachGuard.check({ kind: 'knex', name: this._name ?? 'default', owner: '@leyyo/sql-knex' });
    const ref = this._options.database;
    if (ref === undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.missing-options',
        'A knex setup needs .database(...) before .attach()',
        { name: this._name ?? 'default', method: 'database' },
      );
    }
    this._isUsed = true;
    const item = new SqlKnex(this._name, ref, this._options.knex ?? {});
    knexPool.add(this, item);
    return item;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.sql.knex.repeated-option`, `leyyo.sql.knex.attached`.
   */
  private _set<K extends keyof SqlKnexSetupOptions>(key: K, value: SqlKnexSetupOptions[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.sql.knex.repeated-option',
        `.${key}() can be called once on a knex setup`,
        { method: key },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.sql.knex.attached',
        'This knex setup is already attached; create a new one',
      );
    }
  }
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * Knex on a SQL connection of `@leyyo/sql`:
 * `SqlKnex.create().database('main').attach()`. On PostgreSQL, MySQL and Oracle (and CockroachDB,
 * YugabyteDB and TiDB of leyyo/newsql-mono) `native` runs its queries on the connection's own pool (`await kx.native('users')`, transactions, streams); on
 * MSSQL and SQLite it only builds them. `execute` runs a query on every driver, through the
 * connection's `execute`, with its error classes.
 */
export class SqlKnex {
  /** The name of the knex, unique among the knexes of the process. */
  readonly name: string;
  private readonly _ref: SqlKnexRef;
  private readonly _options: SqlKnexOptions;
  private _database: SqlDatabase | undefined;
  private _native: Knex | undefined;

  /** The setup of a knex. */
  static create(name?: string): SqlKnexSetup {
    return new SqlKnexSetup(name);
  }

  /**
   * Created by `SqlKnexSetup.attach()`; never call it yourself.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  constructor(name: string | undefined, ref: SqlKnexRef, options: SqlKnexOptions) {
    const given = name ?? 'default';
    if (!NAME.test(given)) {
      throw new DeveloperError('leyyo.sql.invalid-name', 'A knex name is kebab-case', {
        name: given,
      });
    }
    this.name = given;
    this._ref = ref;
    this._options = options;
  }

  /**
   * The SQL connection of the knex.
   * @throws {DeveloperError} `leyyo.sql.knex.not-resolved` before bootstrap.
   */
  get database(): SqlDatabase {
    if (this._database === undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.not-resolved',
        'The SQL connection of a knex is known once the application starts',
        { name: this.name },
      );
    }
    return this._database;
  }

  /**
   * The knex instance, created on first use once the connection is open.
   * @throws {DeveloperError} `leyyo.sql.knex.not-resolved` before bootstrap,
   * `leyyo.sql.not-connected` while the connection is closed, `leyyo.sql.knex.unknown-client` for
   * a driver without a knex client.
   */
  get native(): Knex {
    if (this._native === undefined) {
      const database = this.database;
      const tech = database.tech;
      const client = this._options.client ?? CLIENTS[tech];
      if (client === undefined) {
        throw new DeveloperError(
          'leyyo.sql.knex.unknown-client',
          'No knex client is known for this driver; give one in .knex({ client })',
          { name: this.name, tech },
        );
      }
      const pool = POOLED.has(tech)
        ? { connectionPool: database.native as Knex.ConnectionPool }
        : {};
      this._native = knex({
        useNullAsDefault: tech === 'sqlite',
        ...this._options,
        client,
        ...pool,
      });
    }
    return this._native;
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
      rows = result.rows;
      affected += result.affected;
    }
    return { rows, affected };
  }

  /**
   * Finds the SQL connection; `SqlKnexHost` calls it at bootstrap.
   * @throws {DeveloperError} `leyyo.sql.not-found` for a name without a connection,
   * `leyyo.sql.knex.not-a-database` for a token or an object that is not a SQL connection.
   */
  resolve(): void {
    if (this._database !== undefined) {
      return;
    }
    if (typeof this._ref === 'string') {
      this._database = sqls.get(this._ref);
      return;
    }
    const value: unknown = this._ref instanceof Token ? container.get(this._ref) : this._ref;
    if (!(value instanceof SqlDatabase)) {
      throw new DeveloperError(
        'leyyo.sql.knex.not-a-database',
        'A knex was given something that is not a SQL connection',
        { name: this.name, ...(this._ref instanceof Token ? { token: this._ref.toString() } : {}) },
      );
    }
    this._database = value;
  }

  /** The statements of a query in the database's own placeholders. */
  private _statementsOf(query: SqlKnexQuery): Knex.SqlNative[] {
    const compiled: Knex.Sql | Knex.Sql[] = query.toSQL();
    const list = Array.isArray(compiled) ? compiled : [compiled];
    return list.map((i) => {
      if (typeof i.toNative === 'function') {
        return i.toNative();
      }
      // Statements of a schema change come without toNative; a raw statement converts them.
      return i.bindings.length === 0
        ? { sql: i.sql, bindings: [] }
        : this.native.raw(i.sql, i.bindings).toSQL().toNative();
    });
  }
}
