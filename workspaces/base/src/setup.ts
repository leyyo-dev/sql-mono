import {
  attachGuard,
  type ConfigClass,
  type ConfigRef,
  connections,
  DeveloperError,
  Field,
  Fqn,
  HookSet,
  type HookTransport,
  setupChecks,
  sourceSettings,
  type TransportHookOptions,
} from '@leyyo/core';
import { SQL_DEFAULT_NAME, type SqlBase, type SqlSettings, type SqlUniques } from './base.ts';
import type { SqlHook } from './hooks.ts';
import { sqls } from './pool.ts';
import type { SqlConnectionScope } from './sql-connection-scope.ts';
import { FQN } from './leyyo/namespace.ts';

// The pool with the methods the package uses itself.

/** The pool of a server database; the driver's defaults when missing. */
export interface SqlPoolOptions {
  /** The fewest connections kept open. */
  readonly min?: number | undefined;
  /** The most connections open at once. */
  readonly max?: number | undefined;
  /** How long an unused connection stays open. */
  readonly idleTimeoutMs?: number | undefined;
  /**
   * How long a caller waits for a free connection when all are held; then `SqlTimeoutError`.
   * 15 s by default (`SQL_TIMEOUT_DEFAULTS.acquireMs`); `0` waits as long as it takes.
   */
  readonly acquireTimeoutMs?: number | undefined;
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
  /**
   * How long opening a connection may take; 10 s by default (`SQL_TIMEOUT_DEFAULTS.connectMs`),
   * `0` turns it off.
   */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * How long a statement may run; 5 min by default (`SQL_TIMEOUT_DEFAULTS.statementMs`), a ceiling
   * far above normal work. `0` turns it off (the server's own setting applies).
   */
  readonly statementTimeoutMs?: number | undefined;
  /**
   * How long a stream waits for its reader to take the next row; then it ends, gives its
   * connection back, and the next read throws `SqlTimeoutError`. 60 s by default
   * (`SQL_TIMEOUT_DEFAULTS.streamIdleMs`), `0` turns it off.
   */
  readonly streamIdleTimeoutMs?: number | undefined;
  /** Whether the connection is encrypted; the details go to the driver's `.native(...)`. */
  readonly ssl?: boolean | undefined;
  /**
   * How long the client lives: `process` (default), one opened at start or on its first use and
   * shared until shutdown; `request`, one per request, only on a driver that runs so (an edge
   * driver), else a developer error (`leyyo.sql.unsupported-scope`).
   * It never opens at start: with `eager: true` or `SQL_EAGER=true` the request scope is a
   * developer error (`leyyo.sql.eager-request`).
   */
  readonly connectionScope?: SqlConnectionScope | undefined;
  /**
   * Whether the connection opens at start. Off by default: it opens on its first statement (or
   * transaction, stream, batch), so the driver loads its library and connects only then, and a
   * wrong password shows there; its config is still read and checked at start. `SQL_EAGER` wins
   * over it.
   */
  readonly eager?: boolean | undefined;
}

/** The options of a database in a file. */
export interface SqlFileOptions {
  /** The path of the file; `:memory:` for a database in memory. */
  readonly file: string;
  /** Opens the file for reading only. */
  readonly isReadOnly?: boolean | undefined;
  /**
   * How long a statement, a transaction or a lease waits for the one connection while another
   * holds it; then `SqlTimeoutError`. 60 s by default (`SQL_TIMEOUT_DEFAULTS.fileAcquireMs`), `0`
   * waits as long as it takes.
   */
  readonly acquireTimeoutMs?: number | undefined;
  /**
   * How long a stream waits for its reader to take the next row; then it ends and frees the
   * connection, and the next read throws `SqlTimeoutError`. 60 s by default
   * (`SQL_TIMEOUT_DEFAULTS.streamIdleMs`), `0` turns it off.
   */
  readonly streamIdleTimeoutMs?: number | undefined;
  /**
   * How long the client lives: `process` (default), one opened at start or on its first use and
   * shared until shutdown; `request`, one per request, only on a driver that runs so (an edge
   * driver), else a developer error (`leyyo.sql.unsupported-scope`).
   * It never opens at start: with `eager: true` or `SQL_EAGER=true` the request scope is a
   * developer error (`leyyo.sql.eager-request`).
   */
  readonly connectionScope?: SqlConnectionScope | undefined;
  /**
   * Whether the connection opens at start. Off by default: it opens on its first statement (or
   * transaction, stream, batch), so the driver loads its library and connects only then, and a
   * wrong password shows there; its config is still read and checked at start. `SQL_EAGER` wins
   * over it.
   */
  readonly eager?: boolean | undefined;
}

/**
 * The pool part of a driver's config class (`<PREFIX>_POOL_MIN`, `_POOL_MAX`,
 * `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS`): `@Field(SqlPoolConfig) pool!: SqlPoolConfig`.
 * Its FQN lets the data-source hooks find it by the field's type, so the pool's values reach
 * their `fields` (an object no class describes is left out there).
 */
@Fqn(FQN)
export class SqlPoolConfig implements SqlPoolOptions {
  /** The fewest connections kept open. */
  @Field('leyyo.core.Integer | undefined')
  min: number | undefined;
  /** The most connections open at once. */
  @Field('leyyo.core.Integer | undefined')
  max: number | undefined;
  /** How long an unused connection stays open. */
  @Field('leyyo.core.Integer | undefined')
  idleTimeoutMs: number | undefined;
  /** How long a caller waits for a free connection; `0` waits as long as it takes. */
  @Field('leyyo.core.Integer')
  acquireTimeoutMs = 15000;
}

/** Creates a connection from where its settings come from, its name and `.native(...)`. */
export type SqlFactory<D extends SqlBase, O extends object, C extends object, L> = (
  settings: SqlSettings<O, C>,
  name: string,
  native: L | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface SqlSetupLeyyo<D extends SqlBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it (a knex):
   * no `attachGuard`, no name in `sqls`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.sql.missing-options`, `leyyo.core.config.no-config`,
   * `leyyo.core.setup.attached`.
   */
  build(): D;
}

/**
 * The setups a virtual layer of `@leyyo/sql` creates to build a connection it owns (`build()`,
 * outside `sqls`): they are no attach, so `attachGuard` does not check them. Not exported from the
 * package, so only `layer.ts` opens it.
 */
export interface SqlBuildScope {
  /** Whether a setup is being created inside `run`. */
  readonly isOpen: boolean;
  /** Creates a setup inside the scope; `create` is synchronous. */
  run<T>(create: () => T): T;
}

class SqlBuildScopeImpl implements SqlBuildScope {
  private _depth = 0;

  get isOpen(): boolean {
    return this._depth > 0;
  }

  run<T>(create: () => T): T {
    this._depth++;
    try {
      return create();
    } finally {
      this._depth--;
    }
  }
}

/** The scope of the setups a virtual layer builds; internal. */
export const sqlBuildScope: SqlBuildScope = new SqlBuildScopeImpl();

/**
 * The setup of a SQL connection: `.configure(...)` (required), `.native(...)` and `.hook(...)`
 * (optional), `.attach()`. Each method but `.hook(...)` is called at most once; a setup is
 * attached once, and one left without `.attach()` is attached at the start. `L` is the type of the library's own
 * options.
 */
export class SqlSetup<D extends SqlBase, O extends object, C extends object = O, L = never> {
  private readonly _name: string;
  private readonly _create: SqlFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<SqlHook> | undefined;
  private _uniques: SqlUniques | undefined;
  private _isUsed = false;
  private _isOptional = false;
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
    // A connection a virtual layer builds for itself is no attach (`sqlBuildScope`).
    if (!sqlBuildScope.isOpen) {
      attachGuard.check({
        kind: 'SQL connection',
        name: this._name,
        owner: '@leyyo/sql',
        skipCreator: true,
      });
    }
    sqls.$leyyo.track(this);
  }

  /**
   * The settings of the connection: its options (`{ host, database, ... }`), or its config,
   * read at bootstrap from the environment and the config files: the FQN token
   * (`SQL_POSTGRES_CONFIG`), the config class, or an arrow returning it. A connection named
   * other than `main` reads `<PREFIX>_<NAME>_*` (`SQL_POSTGRES_REPORTS_HOST`).
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    setupChecks.once(this._given, 'configure', {
      area: 'sql',
      name: this._name,
      className: this._className,
    });
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, an
   * `application_name`). Where they set what the options set, the options win and a warning is
   * logged.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    setupChecks.once(this._native, 'native', {
      area: 'sql',
      name: this._name,
      className: this._className,
    });
    this._native = { value: options };
    return this;
  }

  /**
   * Makes the connection optional: the application starts without it. When it cannot open, it is
   * logged once as down and tried again in the background; its statements fail at once with
   * `SqlUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  optional(): this {
    this._assertOpen();
    setupChecks.once(this._isOptional ? true : undefined, 'optional', {
      area: 'sql',
      name: this._name,
      className: this._className,
    });
    this._isOptional = true;
    connections.markOptional('sql', this._name);
    return this;
  }

  /**
   * A hook of this connection only, told when it opens and closes: an object of `SqlHook`, or a
   * transport whose `send` takes the events on `sql.opened` and `sql.closed`. Unlike the other
   * methods it may be called several times; each call adds a hook. A connection with hooks of its
   * own sends only to them, not to those of `sqls.hook(...)` or of every data source, unless one
   * of those was attached with `override` (`docs/hooks.md` of leyyo/common-mono, section 1.1).
   * With a `digestKey`, secrets of the config go out as digests. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.setup.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: SqlHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    this._hooks ??= new HookSet<SqlHook>('sql', '@leyyo/sql');
    this._hooks.add(value, options);
    return this;
  }

  /**
   * The fields of the unique constraints and indexes, for the databases whose errors name only the
   * constraint (MySQL, SQL Server; Oracle before 23ai): `.uniques({ uq_users_email: ['email'] })`.
   * A taken key of a declared constraint names its fields in `SqlDuplicateError`
   * (`params.fields`), over what the database tells; a service maps it to the error of its field.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  uniques(value: SqlUniques): this {
    this._assertOpen();
    setupChecks.once(this._uniques, 'uniques', {
      area: 'sql',
      name: this._name,
      className: this._className,
    });
    this._uniques = value;
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap when it is eager, else
   * on its first statement.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.sql.missing-options` without
   * `.configure(...)`, `leyyo.core.config.no-config` for a config given to a driver without one,
   * `leyyo.core.setup.attached`, `leyyo.sql.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({ kind: 'SQL connection', name: this._name, owner: '@leyyo/sql' });
    const database = this._build();
    sqls.$leyyo.add(this, database);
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
        // Also when the build fails: the caller has the error, and the pool must not build this
        // connection of another area again and report it at its next read.
        try {
          return this._build();
        } finally {
          sqls.$leyyo.untrack(this);
        }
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
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its settings: the options themselves or the config section read at bootstrap.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure({ host, database, user, ... }) or .configure(${setupChecks.configTokenOf(this._className)}) (the FQN of the driver's config).\nOr start with the static form: ${this._className}.named('${this._name}').configure(...).`,
        },
      );
    }
    const database = this._create(
      this._settingsOf(this._given.value),
      this._name,
      this._native?.value,
    );
    if (this._hooks !== undefined) {
      database.$leyyo.setHooks(this._hooks);
    }
    if (this._uniques !== undefined) {
      database.$leyyo.setUniques(this._uniques);
    }
    // Used only once built: a build that fails leaves the setup open, so the start reports
    // the real error, not `leyyo.core.setup.attached`.
    this._isUsed = true;
    return database;
  }

  /** Options for an object; the driver's config (or its fork for the name) for a reference. */
  private _settingsOf(value: O | ConfigRef<C>): SqlSettings<O, C> {
    return sourceSettings.of(value, this._own, { area: 'sql', name: this._name }, SQL_DEFAULT_NAME);
  }

  /** The driver class this setup builds, for the examples of its errors (`Sql<Driver>` without a config, so a memory or third-party driver is never named after another one). */
  private get _className(): string {
    return setupChecks.classOf(this._own, 'Sql<Driver>');
  }

  private _assertOpen(): void {
    setupChecks.open(this._isUsed, { area: 'sql', name: this._name, className: this._className });
  }
}
