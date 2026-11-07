import {
  attachGuard,
  configOptionsOf,
  DeveloperError,
  Field,
  forkConfig,
  getFqn,
  type ConfigClass,
  type ConfigRef,
} from '@leyyo/core';
import { SQL_DEFAULT_NAME, type SqlBase, type SqlSettings } from './base.ts';
import { sqls, type SqlPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = sqls as SqlPoolImpl;

/** The pool of a server database; the driver's defaults when missing. */
export interface SqlPoolOptions {
  /** The fewest connections kept open. */
  readonly min?: number | undefined;
  /** The most connections open at once. */
  readonly max?: number | undefined;
  /** How long an unused connection stays open. */
  readonly idleTimeoutMs?: number | undefined;
}

/** The options of a database on a server, the same for every such driver. */
export interface SqlServerOptions {
  /** The host of the server. */
  readonly host: string;
  /** The port; the driver's default port when missing. */
  readonly port?: number | undefined;
  /** The database; the service name for Oracle. */
  readonly database: string;
  /** The user. */
  readonly user: string;
  /** The password; missing for a server without authentication. */
  readonly password?: string | undefined;
  /** The pool of connections. */
  readonly pool?: SqlPoolOptions | undefined;
  /** How long opening a connection may take. */
  readonly connectTimeoutMs?: number | undefined;
  /** How long a statement may run. */
  readonly statementTimeoutMs?: number | undefined;
  /** Whether the connection is encrypted; the details go to the driver's `.native(...)`. */
  readonly ssl?: boolean | undefined;
}

/** The options of a database in a file. */
export interface SqlFileOptions {
  /** The path of the file; `:memory:` for a database in memory. */
  readonly file: string;
  /** Opens the file for reading only. */
  readonly isReadOnly?: boolean | undefined;
}

/**
 * The pool part of a driver's config class (`<PREFIX>_POOL_MIN`, `_POOL_MAX`,
 * `_POOL_IDLE_TIMEOUT_MS`): `@Field(SqlPoolConfig) pool!: SqlPoolConfig`.
 */
export class SqlPoolConfig implements SqlPoolOptions {
  /** The fewest connections kept open. */
  @Field('integer | undefined') min: number | undefined;
  /** The most connections open at once. */
  @Field('integer | undefined') max: number | undefined;
  /** How long an unused connection stays open. */
  @Field('integer | undefined') idleTimeoutMs: number | undefined;
}

/** Creates a connection from where its settings come from, its name and `.native(...)`. */
export type SqlFactory<D extends SqlBase, O extends object, C extends object, L> = (
  settings: SqlSettings<O, C>,
  name: string,
  native: L | undefined,
) => D;

// One fork per driver config and connection name, so a name read again finds the same section.
const forks = new Map<ConfigClass, Map<string, ConfigClass>>();

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface SqlSetupLeyyo<D extends SqlBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it (a knex):
   * no `attachGuard`, no name in `sqls`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.sql.missing-options`, `leyyo.sql.no-config`,
   * `leyyo.sql.attached`.
   */
  build(): D;
}

/**
 * The setup of a SQL connection: `.configure(...)` (required), `.native(...)` (optional),
 * `.attach()`. Each method is called at most once; a setup is attached once, and one never
 * attached stops the start. `L` is the type of the library's own options.
 */
export class SqlSetup<D extends SqlBase, O extends object, C extends object = O, L = never> {
  private readonly _name: string;
  private readonly _create: SqlFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _isUsed = false;
  private _leyyo: SqlSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config
   * class (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: SqlFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? SQL_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    databasePool.track(this);
  }

  /**
   * The settings of the connection: its options (`{ host, database, ... }`), or its config,
   * read at bootstrap from the environment and the config files: the FQN token
   * (`SQL_POSTGRES_CONFIG`), the config class, or an arrow returning it. A connection named
   * other than `main` reads `<PREFIX>_<NAME>_*` (`SQL_POSTGRES_REPORTS_HOST`).
   * @throws {DeveloperError} `leyyo.sql.repeated-option`, `leyyo.sql.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    if (this._given !== undefined) {
      throw new DeveloperError(
        'leyyo.sql.repeated-option',
        '.configure() can be called once on a SQL setup',
        { method: 'configure' },
      );
    }
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, an
   * `application_name`). Where they set what the options set, the options win and a warning is
   * logged.
   * @throws {DeveloperError} `leyyo.sql.repeated-option`, `leyyo.sql.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    if (this._native !== undefined) {
      throw new DeveloperError(
        'leyyo.sql.repeated-option',
        '.native() can be called once on a SQL setup',
        { method: 'native' },
      );
    }
    this._native = { value: options };
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.missing-options` without
   * `.configure(...)`, `leyyo.sql.no-config` for a config given to a driver without one,
   * `leyyo.sql.attached`, `leyyo.sql.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({ kind: 'SQL connection', name: this._name, owner: '@leyyo/sql' });
    const database = this._build();
    databasePool.add(this, database);
    return database;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): SqlSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        const database = this._build();
        databasePool.untrack(this);
        return database;
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.sql.missing-options',
        'A SQL setup needs .configure(...) before .attach()',
        { name: this._name, method: 'configure' },
      );
    }
    this._isUsed = true;
    return this._create(this._settingsOf(this._given.value), this._name, this._native?.value);
  }

  /** Options for an object; the driver's config (or its fork for the name) for a reference. */
  private _settingsOf(value: O | ConfigRef<C>): SqlSettings<O, C> {
    if (typeof value === 'object') {
      return { options: value };
    }
    const own = this._own;
    if (own === undefined) {
      throw new DeveloperError(
        'leyyo.sql.no-config',
        'This SQL driver has no config; give .configure(...) its options',
        { name: this._name },
      );
    }
    return { ref: value, own, section: this._sectionOf(own) };
  }

  /**
   * The driver's config for `main`; a fork of it for another name, made once, with the name added
   * to the prefix and the FQN, so its keys are known before the load.
   */
  private _sectionOf(own: ConfigClass<C>): ConfigClass<C> {
    if (this._name === SQL_DEFAULT_NAME) {
      return own;
    }
    const byName = forks.get(own) ?? new Map<string, ConfigClass>();
    forks.set(own, byName);
    const known = byName.get(this._name);
    if (known !== undefined) {
      return known as ConfigClass<C>;
    }
    const options = configOptionsOf(own);
    const fqn = getFqn(own) ?? own.name;
    if (options === undefined) {
      throw new DeveloperError('leyyo.sql.no-config', `${fqn} is not a @Config class`, {
        name: this._name,
      });
    }
    const words = this._name.split('-');
    const pascal = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
    const forkFqn = fqn.endsWith('Config')
      ? `${fqn.slice(0, -6)}${pascal}Config`
      : `${fqn}${pascal}`;
    const fork = forkConfig(own, forkFqn, {
      prefix: `${options.prefix}_${words.join('_').toUpperCase()}`,
      ...(options.path === undefined ? {} : { path: `${options.path}.${this._name}` }),
    });
    byName.set(this._name, fork);
    return fork;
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
