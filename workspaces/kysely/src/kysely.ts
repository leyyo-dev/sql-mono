import { isDeepStrictEqual } from 'node:util';
import { attachGuard, DeveloperError, logger, testResets } from '@leyyo/core';
import { sqls, type SqlBase } from '@leyyo/sql';
import { Kysely, type KyselyConfig } from 'kysely';
import {
  sqlKyselyTypes,
  type SqlKyselyTypeEntry,
  type SqlKyselyType,
  type SqlKyselyTypes,
} from './registry.ts';

/** What `.native(...)` takes: Kysely's own config (`plugins`, `log`), without the dialect. */
export type SqlKyselyNative = Omit<KyselyConfig, 'dialect'>;

/** The tables of a database, as Kysely types it: `interface Database { users: UserTable }`. */
export type SqlKyselyDatabase = object;

/** The name of a Kysely instance created without one. */
const DEFAULT_NAME = 'main';

/** The pool of the kyselies, with the methods the package uses itself; not exported from the package. */
export class SqlKyselyPoolImpl implements SqlKyselyPool {
  private readonly _kyselies = new Map<string, SqlKysely>();
  private readonly _pending = new Set<object>();

  get(name = DEFAULT_NAME): SqlKysely {
    const found = this._kyselies.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.sql.kysely.not-found', 'No Kysely instance of this name', {
        name,
        hint: 'The pool holds only attached Kysely instances, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name: SqlKysely.named('${name}').configure('postgres'), or ask for an attached name (${[...this._kyselies.keys()].join(', ') || 'none'}); read it after bootstrap.`,
      });
    }
    return found;
  }

  find(name = DEFAULT_NAME): SqlKysely | undefined {
    return this._kyselies.get(name);
  }

  list(): SqlKysely[] {
    return [...this._kyselies.values()];
  }

  $testReset(): void {
    this._kyselies.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached Kysely instance.
   * @throws {DeveloperError} `leyyo.sql.kysely.duplicate-name`.
   */
  add(setup: object, item: SqlKysely): void {
    this._pending.delete(setup);
    if (this._kyselies.has(item.name)) {
      throw new DeveloperError(
        'leyyo.sql.kysely.duplicate-name',
        'A Kysely instance of this name is already attached',
        {
          name: item.name,
          hint: 'Every Kysely instance is found by its name; a second one with the same name could not be found again.',
          fix: `Create the "${item.name}" setup once, or give the second one another name: SqlKysely.named('other-name').configure(...).`,
        },
      );
    }
    this._kyselies.set(item.name, item);
  }

  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * Kysely instance.
   * @throws {DeveloperError} the errors of `attach()`, and the errors of `SqlKysely.resolve`.
   */
  async verify(): Promise<void> {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
    await Promise.all([...this._kyselies.values()].map((i) => i.resolve()));
  }

  /** Closes the connections the kyselies own; one that fails does not keep the others open. */
  async close(): Promise<void> {
    await Promise.allSettled([...this._kyselies.values()].map((i) => i.close()));
  }
}

/** The kyselies of the process, by name. */
export interface SqlKyselyPool {
  /**
   * The Kysely instance of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.sql.kysely.not-found` when there is none.
   */
  get(name?: string): SqlKysely;
  /** The Kysely instance of the name, or `undefined`. */
  find(name?: string): SqlKysely | undefined;
  /** Every Kysely instance, in the order they were attached. */
  list(): SqlKysely[];
  /** Only for tests: forgets every Kysely instance and setup. */
  $testReset(): void;
}

/** The kyselies of the process: `kyselies.get('reports')`. */
export const kyselies: SqlKyselyPool = new SqlKyselyPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql-kysely.kyselies', () => {
  kyselies.$testReset();
});

// The pool with the methods the package uses itself.
const kyselyPool = kyselies as SqlKyselyPoolImpl;

/** What `.configure(...)` was given: the database type and its options, if any. */
interface SqlKyselyGiven {
  readonly type: string;
  readonly entry: SqlKyselyTypeEntry;
  readonly options: object | undefined;
}

/**
 * The setup of a Kysely instance: `.configure(type, options?)` (required), `.native(...)` (optional),
 * `.attach()`. Each method is called at most once; a setup is attached once, and one never
 * attached stops the start.
 */
export class SqlKyselySetup {
  private readonly _name: string;
  private _given: SqlKyselyGiven | undefined;
  private _native: SqlKyselyNative | undefined;
  private _isUsed = false;

  /** Takes the name given to `create`. */
  constructor(name: string | undefined) {
    this._name = name ?? DEFAULT_NAME;
    attachGuard.check({ kind: 'kysely', name: this._name, owner: '@leyyo/sql-kysely' });
    kyselyPool.track(this);
  }

  /**
   * The database type and its options. Without options the driver's config is read at bootstrap
   * (`.configure('postgres')` reads `SQL_POSTGRES_*`, a Kysely instance named `reports`
   * `SQL_POSTGRES_REPORTS_*`).
   * @throws {DeveloperError} `leyyo.sql.kysely.unknown-type`, `leyyo.sql.kysely.repeated-option`,
   * `leyyo.sql.kysely.attached`.
   */
  configure<T extends SqlKyselyType>(type: T, options?: SqlKyselyTypes[T]): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    const entry = sqlKyselyTypes.find(type);
    if (entry === undefined) {
      throw new DeveloperError(
        'leyyo.sql.kysely.unknown-type',
        'No Kysely database type of this name',
        {
          type,
          known: sqlKyselyTypes.list(),
          hint: 'A Kysely instance runs on a registered database type, which names the driver package to load at bootstrap.',
          fix: `Use one of the registered types: ${sqlKyselyTypes.list().join(', ')}.\nA type of another package is registered by importing that package first; your own one with sqlKyselyTypes.register('${type}', { ... }).`,
        },
      );
    }
    this._given = { type, entry, options };
    return this;
  }

  /**
   * Kysely's own config (`plugins`, `log`); the dialect comes from the database type.
   * @throws {DeveloperError} `leyyo.sql.kysely.repeated-option`, `leyyo.sql.kysely.attached`.
   */
  native(options: SqlKyselyNative): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = options;
    return this;
  }

  /**
   * Creates the Kysely instance and adds it to the pool; its connection is opened or shared at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.kysely.missing-options`
   * without `.configure(...)`, `leyyo.sql.kysely.attached`, `leyyo.sql.kysely.duplicate-name`,
   * `leyyo.sql.invalid-name`.
   */
  attach(): SqlKysely {
    this._assertOpen();
    attachGuard.check({ kind: 'kysely', name: this._name, owner: '@leyyo/sql-kysely' });
    const given = this._given;
    if (given === undefined) {
      throw new DeveloperError(
        'leyyo.sql.kysely.missing-options',
        'A Kysely instance setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A Kysely instance needs its database type, and the options or the driver config to read.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure('postgres') reads SQL_POSTGRES_*; .configure('postgres', { host, database, user, ... }) takes the options.\nOr start with the static form: SqlKysely.named('${this._name}').configure('postgres').`,
        },
      );
    }
    this._isUsed = true;
    const item = new SqlKysely(this._name, given, this._native ?? {});
    kyselyPool.add(this, item);
    return item;
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.sql.kysely.repeated-option',
        `.${method}() can be called once on a Kysely instance setup`,
        {
          name: this._name,
          method,
          hint: 'Each step of a Kysely instance setup is given once; a second call would silently replace the first.',
          fix: `Call .${method}(...) once on the "${this._name}" setup, with everything in that one call; for a second Kysely instance create another setup with another name.`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.sql.kysely.attached',
        'This Kysely setup is already attached; create a new one',
        {
          name: this._name,
          hint: 'A setup builds its Kysely instance once, at .attach() or at bootstrap; changing it afterwards would not reach it.',
          fix: `Call .configure(...) and .native(...) before .attach() on the "${this._name}" setup; for another Kysely instance create a new setup: SqlKysely.named('other-name').configure(...).`,
        },
      );
    }
  }
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * Kysely on a SQL database of a type: `SqlKysely.create().configure('postgres').attach()`. At
 * bootstrap it loads the type's driver and opens a connection of its own with it, or shares the
 * connection of an attached one with the same parameters; Kysely runs on that connection's own
 * client (the pool, or the SQLite database) through its dialect, and destroying it never closes the
 * connection.
 */
export class SqlKysely<DB extends SqlKyselyDatabase = SqlKyselyDatabase> {
  /** The name of the instance, unique among the Kysely instances of the process. */
  readonly name: string;
  /** The database type, e.g. `postgres`. */
  readonly type: string;
  private readonly _given: SqlKyselyGiven;
  private readonly _options: SqlKyselyNative;
  private _database: SqlBase | undefined;
  private _isOwned = false;
  private _native: Kysely<DB> | undefined;

  /** The setup of a Kysely instance. */
  static create(name?: string): SqlKyselySetup {
    return new SqlKyselySetup(name);
  }

  /**
   * The setup of the Kysely instance `main`, configured: `SqlKysely.configure('postgres')`. The steps after it
   * chain; `.attach()` is optional, else it is attached when the application starts.
   */
  static configure<T extends SqlKyselyType>(type: T, options?: SqlKyselyTypes[T]): SqlKyselySetup {
    return new SqlKyselySetup(undefined).configure(type, options);
  }

  /** The setup of a Kysely instance with a name, configured next: `SqlKysely.named('cache').configure('sqlite')`. */
  static named(name: string): Pick<SqlKyselySetup, 'configure'> {
    const setup = new SqlKyselySetup(name);
    return { configure: (type, options) => setup.configure(type, options) };
  }

  /**
   * Created by `SqlKyselySetup.attach()`; never call it yourself.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  constructor(name: string, given: SqlKyselyGiven, options: SqlKyselyNative) {
    if (!NAME.test(name)) {
      throw new DeveloperError('leyyo.sql.invalid-name', 'A Kysely instance name is kebab-case', {
        name,
        hint: 'A Kysely instance name is a lookup key and the name of its own SQL connection (config prefix SQL_{DRIVER}_{NAME}_*); kebab-case keeps one form.',
        fix: "Give the setup a kebab-case name: SqlKysely.named('orders-admin').configure('postgres'), or SqlKysely.configure('postgres') for main.",
      });
    }
    this.name = name;
    this.type = given.type;
    this._given = given;
    this._options = options;
  }

  /**
   * The SQL connection of the instance: its own, or the attached one it shares.
   * @throws {DeveloperError} `leyyo.sql.kysely.not-resolved` before bootstrap.
   */
  get database(): SqlBase {
    if (this._database === undefined) {
      throw new DeveloperError(
        'leyyo.sql.kysely.not-resolved',
        'The SQL connection of a Kysely instance is known once the application starts',
        {
          name: this.name,
          hint: 'The Kysely instance loads its driver and opens or shares its SQL connection at bootstrap, after the config is loaded.',
          fix: `Use the Kysely instance in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: kyselies.get('${this.name}').database.`,
        },
      );
    }
    return this._database;
  }

  /** Whether the instance opened its connection itself, instead of sharing an attached one. */
  get isOwned(): boolean {
    return this._isOwned;
  }

  /**
   * The Kysely instance, typed by the tables of the database, created on first use once the
   * connection is open.
   * @throws {DeveloperError} `leyyo.sql.kysely.not-resolved` before bootstrap,
   * `leyyo.sql.not-open` while the connection is closed.
   */
  get native(): Kysely<DB> {
    this._native ??= new Kysely<DB>({
      ...this._options,
      dialect: this._given.entry.dialectOf(this.database),
    });
    return this._native;
  }

  /**
   * Loads the driver of the type and makes the connection: an attached connection of the driver
   * with the same parameters (options and `.native(...)`) is shared, otherwise the instance opens
   * one of its own. `SqlKyselyHost` calls it at bootstrap, after the config is loaded.
   * @throws {DeveloperError} `leyyo.sql.kysely.missing-driver` when the driver is not installed,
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
        'leyyo.sql.kysely.missing-driver',
        `The Kysely type ${type} needs ${entry.packageName}; install it`,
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
        'Several SQL connections have the parameters of this Kysely instance',
        {
          name: this.name,
          connections: matches.map((d) => d.name),
          hint: 'A Kysely instance shares an attached connection with the same parameters and no .native(...); with several it cannot choose one.',
          fix: `Keep one connection of these parameters (${matches.map((d) => d.name).join(', ')}), or give the others their own .native(...) so the Kysely instance shares the remaining one.`,
        },
      );
    }
    const shared = matches[0];
    if (shared !== undefined) {
      this._database = shared;
      logger.named(this).info('A Kysely instance shares a SQL connection', {
        kysely: this.name,
        connection: shared.name,
      });
      return;
    }
    await own.connect();
    this._database = own;
    this._isOwned = true;
  }

  /**
   * Destroys the Kysely instance and closes the connection it owns; a shared one is closed by its
   * own lifecycle.
   */
  async close(): Promise<void> {
    const native = this._native;
    this._native = undefined;
    await native?.destroy();
    if (this._isOwned) {
      await this._database?.close();
    }
  }
}
