import { attachGuard, DeveloperError } from '@leyyo/core';
import type { SqlDatabase } from './database.ts';
import { sqls, type SqlPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = sqls as SqlPoolImpl;

/** The pool of a server database; the driver's defaults when missing. */
export interface SqlPoolOptions {
  /** The fewest connections kept open. */
  readonly min?: number;
  /** The most connections open at once. */
  readonly max?: number;
  /** How long an unused connection stays open. */
  readonly idleTimeoutMs?: number;
}

/** The options of `.sql(...)` for a database on a server, the same for every such driver. */
export interface SqlServerOptions {
  /** The host of the server. */
  readonly host: string;
  /** The port; the driver's default port when missing. */
  readonly port?: number;
  /** The database; the service name for Oracle. */
  readonly database: string;
  /** The user. */
  readonly user: string;
  /** The password. */
  readonly password: string;
  /** The pool of connections. */
  readonly pool?: SqlPoolOptions;
  /** How long opening a connection may take. */
  readonly connectTimeoutMs?: number;
  /** How long a statement may run. */
  readonly statementTimeoutMs?: number;
  /** Whether the connection is encrypted; the details go to the driver's own method. */
  readonly ssl?: boolean;
}

/** The options of `.sql(...)` for a database in a file. */
export interface SqlFileOptions {
  /** The path of the file; `:memory:` for a database in memory. */
  readonly file: string;
  /** Opens the file for reading only. */
  readonly isReadOnly?: boolean;
}

/** Options a setup collects, by setup method; a driver adds its own method's. */
export interface SqlSetupOptions<C extends object> {
  /** The options of `.sql(...)`. */
  readonly sql?: C;
}

/** Creates the connection from the collected options; a driver passes a closure over its constructor. */
export type SqlFactory<D extends SqlDatabase, O extends object> = (
  options: Readonly<O>,
  name: string | undefined,
) => D;

/**
 * The setup of a SQL connection: `.sql(...)`, the driver's own method, `.attach()`. Each method is
 * called at most once; a setup is attached once, and one never attached stops the start.
 */
export class SqlSetup<
  D extends SqlDatabase,
  C extends object,
  O extends SqlSetupOptions<C> = SqlSetupOptions<C>,
> {
  private readonly _name: string | undefined;
  private readonly _create: SqlFactory<D, O>;
  private readonly _options: Partial<O> = {};
  private _isUsed = false;

  /** Takes the name given to `create` and how the connection is made. */
  constructor(name: string | undefined, create: SqlFactory<D, O>) {
    this._name = name;
    this._create = create;
    databasePool.track(this);
  }

  /**
   * The Leyyo options: where the database is and how to log in, the same for every driver.
   * @throws {DeveloperError} `leyyo.sql.repeated-option`, `leyyo.sql.attached`.
   */
  sql(options: C): this {
    return this.set('sql', options);
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.missing-options` without `.sql(...)`,
   * `leyyo.sql.attached`, `leyyo.sql.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'SQL connection',
      name: this._name ?? 'default',
      owner: '@leyyo/sql',
    });
    if (this._options.sql === undefined) {
      throw new DeveloperError(
        'leyyo.sql.missing-options',
        'A SQL setup needs .sql(...) before .attach()',
        { name: this._name ?? 'default', method: 'sql' },
      );
    }
    this._isUsed = true;
    const database = this._create(this._options as O, this._name);
    databasePool.add(this, database);
    return database;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.sql.repeated-option`, `leyyo.sql.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.sql.repeated-option',
        `.${String(key)}() can be called once on a SQL setup`,
        { method: String(key) },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.sql.attached',
        'This SQL setup is already attached; create a new one',
      );
    }
  }
}
