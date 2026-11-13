import { isDeepStrictEqual } from 'node:util';
import { attachGuard, DeveloperError, logger, testResets } from '@leyyo/core';
import { sqls, type SqlBase, type SqlResult } from '@leyyo/sql';
import knex, { type Knex } from 'knex';
import {
  sqlKnexTypes,
  type SqlKnexTypeEntry,
  type SqlKnexType,
  type SqlKnexTypes,
} from './registry.ts';

/** What `.native(...)` takes: knex's own config, without what the SQL connection owns. */
export type SqlKnexNative = Omit<Knex.Config, 'connection' | 'connectionPool' | 'pool'>;

/** What `execute` runs: a query, a raw statement or a schema change of the knex. */
export type SqlKnexQuery = Knex.QueryBuilder | Knex.Raw | Knex.SchemaBuilder;

/** The name of a knex created without one. */
const DEFAULT_NAME = 'main';

/** The pool of the knexes, with the methods the package uses itself; not exported from the package. */
export class SqlKnexPoolImpl implements SqlKnexPool {
  private readonly _knexes = new Map<string, SqlKnex>();
  private readonly _pending = new Set<object>();

  get(name = DEFAULT_NAME): SqlKnex {
    const found = this._knexes.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.sql.knex.not-found', 'No knex of this name', {
        name,
        hint: 'The pool holds only attached knexes, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name: SqlKnex.named('${name}').configure('postgres'), or ask for an attached name (${[...this._knexes.keys()].join(', ') || 'none'}); read it after bootstrap.`,
      });
    }
    return found;
  }

  find(name = DEFAULT_NAME): SqlKnex | undefined {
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
        {
          name: item.name,
          hint: 'Every knex is found by its name; a second one with the same name could not be found again.',
          fix: `Create the "${item.name}" setup once, or give the second one another name: SqlKnex.named('other-name').configure(...).`,
        },
      );
    }
    this._knexes.set(item.name, item);
  }

  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * knex.
   * @throws {DeveloperError} the errors of `attach()`, and the errors of `SqlKnex.resolve`.
   */
  async verify(): Promise<void> {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
    await Promise.all([...this._knexes.values()].map((i) => i.resolve()));
  }

  /** Closes the connections the knexes own; one that fails does not keep the others open. */
  async close(): Promise<void> {
    await Promise.allSettled([...this._knexes.values()].map((i) => i.close()));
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
}

/** The knexes of the process: `knexes.get('reports')`. */
export const knexes: SqlKnexPool = new SqlKnexPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql-knex.knexes', () => {
  knexes.$testReset();
});

// The pool with the methods the package uses itself.
const knexPool = knexes as SqlKnexPoolImpl;

/** What `.configure(...)` was given: the database type and its options, if any. */
interface SqlKnexGiven {
  readonly type: string;
  readonly entry: SqlKnexTypeEntry;
  readonly options: object | undefined;
}

/**
 * The setup of a knex: `.configure(type, options?)` (required), `.native(...)` (optional),
 * `.attach()`. Each method is called at most once; a setup is attached once, and one never
 * attached stops the start.
 */
export class SqlKnexSetup {
  private readonly _name: string;
  private _given: SqlKnexGiven | undefined;
  private _native: SqlKnexNative | undefined;
  private _isUsed = false;

  /** Takes the name given to `create`. */
  constructor(name: string | undefined) {
    this._name = name ?? DEFAULT_NAME;
    attachGuard.check({ kind: 'knex', name: this._name, owner: '@leyyo/sql-knex' });
    knexPool.track(this);
  }

  /**
   * The database type and its options. Without options the driver's config is read at bootstrap
   * (`.configure('postgres')` reads `SQL_POSTGRES_*`, a knex named `reports`
   * `SQL_POSTGRES_REPORTS_*`).
   * @throws {DeveloperError} `leyyo.sql.knex.unknown-type`, `leyyo.sql.knex.repeated-option`,
   * `leyyo.sql.knex.attached`.
   */
  configure<T extends SqlKnexType>(type: T, options?: SqlKnexTypes[T]): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    const entry = sqlKnexTypes.find(type);
    if (entry === undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.unknown-type',
        'No knex database type of this name',
        {
          type,
          known: sqlKnexTypes.list(),
          hint: 'A knex runs on a registered database type, which names the driver package to load at bootstrap.',
          fix: `Use one of the registered types: ${sqlKnexTypes.list().join(', ')}.\nA type of another package is registered by importing that package first; your own one with sqlKnexTypes.register('${type}', { ... }).`,
        },
      );
    }
    this._given = { type, entry, options };
    return this;
  }

  /**
   * Knex's own config (`wrapIdentifier`, `postProcessResponse`, `searchPath`, `debug`, ...); the
   * client comes from the database type unless it is given here.
   * @throws {DeveloperError} `leyyo.sql.knex.repeated-option`, `leyyo.sql.knex.attached`.
   */
  native(options: SqlKnexNative): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = options;
    return this;
  }

  /**
   * Creates the knex and adds it to the pool; its connection is opened or shared at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.knex.missing-options`
   * without `.configure(...)`, `leyyo.sql.knex.attached`, `leyyo.sql.knex.duplicate-name`,
   * `leyyo.sql.invalid-name`.
   */
  attach(): SqlKnex {
    this._assertOpen();
    attachGuard.check({ kind: 'knex', name: this._name, owner: '@leyyo/sql-knex' });
    const given = this._given;
    if (given === undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.missing-options',
        'A knex setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A knex needs its database type, and the options or the driver config to read.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure('postgres') reads SQL_POSTGRES_*; .configure('postgres', { host, database, user, ... }) takes the options.\nOr start with the static form: SqlKnex.named('${this._name}').configure('postgres').`,
        },
      );
    }
    this._isUsed = true;
    const item = new SqlKnex(this._name, given, this._native ?? {});
    knexPool.add(this, item);
    return item;
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.repeated-option',
        `.${method}() can be called once on a knex setup`,
        {
          name: this._name,
          method,
          hint: 'Each step of a knex setup is given once; a second call would silently replace the first.',
          fix: `Call .${method}(...) once on the "${this._name}" setup, with everything in that one call; for a second knex create another setup with another name.`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.sql.knex.attached',
        'This knex setup is already attached; create a new one',
        {
          name: this._name,
          hint: 'A setup builds its knex once, at .attach() or at bootstrap; changing it afterwards would not reach it.',
          fix: `Call .configure(...) and .native(...) before .attach() on the "${this._name}" setup; for another knex create a new setup: SqlKnex.named('other-name').configure(...).`,
        },
      );
    }
  }
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * Knex on a SQL database of a type: `SqlKnex.create().configure('postgres').attach()`. At
 * bootstrap it loads the type's driver and opens a connection of its own with it, or shares the
 * connection of an attached one with the same parameters. `native` runs its queries on the
 * connection (`await kx.native('users')`, transactions, streams): on the pool of PostgreSQL, MySQL
 * and Oracle, on the tedious connections of the MSSQL pool, on the one database of SQLite.
 * `execute` runs a query on every type, through the connection's `execute`, with its error
 * classes.
 */
export class SqlKnex {
  /** The name of the knex, unique among the knexes of the process. */
  readonly name: string;
  /** The database type, e.g. `postgres`. */
  readonly type: string;
  private readonly _given: SqlKnexGiven;
  private readonly _options: SqlKnexNative;
  private _database: SqlBase | undefined;
  private _isOwned = false;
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
    if (!NAME.test(name)) {
      throw new DeveloperError('leyyo.sql.invalid-name', 'A knex name is kebab-case', {
        name,
        hint: 'A knex name is a lookup key and the name of its own SQL connection (config prefix SQL_{DRIVER}_{NAME}_*); kebab-case keeps one form.',
        fix: "Give the setup a kebab-case name: SqlKnex.named('orders-admin').configure('postgres'), or SqlKnex.configure('postgres') for main.",
      });
    }
    this.name = name;
    this.type = given.type;
    this._given = given;
    this._options = options;
  }

  /**
   * The SQL connection of the knex: its own, or the attached one it shares.
   * @throws {DeveloperError} `leyyo.sql.knex.not-resolved` before bootstrap.
   */
  get database(): SqlBase {
    if (this._database === undefined) {
      throw new DeveloperError(
        'leyyo.sql.knex.not-resolved',
        'The SQL connection of a knex is known once the application starts',
        {
          name: this.name,
          hint: 'The knex loads its driver and opens or shares its SQL connection at bootstrap, after the config is loaded.',
          fix: `Use the knex in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: knexes.get('${this.name}').database.`,
        },
      );
    }
    return this._database;
  }

  /** Whether the knex opened its connection itself, instead of sharing an attached one. */
  get isOwned(): boolean {
    return this._isOwned;
  }

  /**
   * The knex instance, created on first use once the connection is open.
   * @throws {DeveloperError} `leyyo.sql.knex.not-resolved` before bootstrap,
   * `leyyo.sql.not-open` while the connection is closed.
   */
  get native(): Knex {
    if (this._native === undefined) {
      const database = this.database;
      const { entry } = this._given;
      const pool = entry.isPooled
        ? { connectionPool: (entry.poolOf?.(database) ?? database.native) as Knex.ConnectionPool }
        : {};
      this._native = knex({
        ...(entry.client === 'better-sqlite3' ? { useNullAsDefault: true } : {}),
        ...this._options,
        client: this._options.client ?? entry.client,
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
   * Loads the driver of the type and makes the connection: an attached connection of the driver
   * with the same parameters (options and `.native(...)`) is shared, otherwise the knex opens one
   * of its own. `SqlKnexHost` calls it at bootstrap, after the config is loaded.
   * @throws {DeveloperError} `leyyo.sql.knex.missing-driver` when the driver is not installed,
   * `leyyo.sql.ambiguous-share` when several attached connections match, the errors of the
   * driver's config and of its connect.
   */
  async resolve(): Promise<void> {
    if (this._database !== undefined) {
      return;
    }
    const { type, entry, options } = this._given;
    let driver;
    try {
      driver = await entry.load();
    } catch (e) {
      throw new DeveloperError(
        'leyyo.sql.knex.missing-driver',
        `The knex type ${type} needs ${entry.packageName}; install it`,
        {
          name: this.name,
          type,
          packageName: entry.packageName,
          reason: e instanceof Error ? e.message : String(e),
          hint: 'The drivers are optional peer dependencies; only the driver of a type in use is installed, and it is loaded at bootstrap.',
          fix: `npm install ${entry.packageName}\nIf it is installed, the reason param says why it did not load.`,
        },
      );
    }
    const own = driver
      .create(this.name)
      .configure(options ?? entry.config)
      .$leyyo.build();
    const wanted = own.$leyyo.options();
    const matches = sqls
      .list()
      .filter(
        (d) =>
          d.constructor === own.constructor &&
          isDeepStrictEqual(d.$leyyo.options(), wanted) &&
          d.$leyyo.library === undefined,
      );
    if (matches.length > 1) {
      throw new DeveloperError(
        'leyyo.sql.ambiguous-share',
        'Several SQL connections have the parameters of this knex',
        {
          name: this.name,
          connections: matches.map((d) => d.name),
          hint: 'A knex shares an attached connection with the same parameters and no .native(...); with several it cannot choose one.',
          fix: `Keep one connection of these parameters (${matches.map((d) => d.name).join(', ')}), or give the others their own .native(...) so the knex shares the remaining one.`,
        },
      );
    }
    const shared = matches[0];
    if (shared !== undefined) {
      this._database = shared;
      logger.named(this).info('A knex shares a SQL connection', {
        knex: this.name,
        connection: shared.name,
      });
      return;
    }
    await own.connect();
    this._database = own;
    this._isOwned = true;
  }

  /** Closes the connection the knex owns; a shared one is closed by its own lifecycle. */
  async close(): Promise<void> {
    if (this._isOwned) {
      await this._database?.close();
    }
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
