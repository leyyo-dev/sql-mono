import { isDeepStrictEqual } from 'node:util';
import { attachGuard, DeveloperError, logger, type ErrorParams } from '@leyyo/core';
import type { SqlBase } from './base.ts';
import { sqls } from './pool.ts';
import { sqlBuildScope } from './setup.ts';

const connectionsLog = logger.named('leyyo.sql.SqlLayerConnections');
const poolLog = logger.named('leyyo.sql.SqlLayerPool');

/** The name of a layer item created without one. */
const DEFAULT_NAME = 'main';

/**
 * The class of a driver as a virtual layer (`@leyyo/sql-knex`, `@leyyo/sql-kysely`) uses it:
 * `create(name)` and the setup chain, to build a connection outside the driver's pool.
 */
export interface SqlLayerDriver {
  create(name: string): {
    configure(value: object | string): { readonly $leyyo: { build(): SqlBase } };
  };
}

/** What the pool of a virtual layer needs of its items. */
export interface SqlLayerItem {
  /** The name of the item, unique in its layer. */
  readonly name: string;
  /** Opens or shares the item's connection; called at bootstrap. */
  resolve(): Promise<void>;
  /** Closes the connection the item owns. */
  close(): Promise<void>;
}

/** The connection of a layer item: an attached one it shares, or one of its own. */
export interface SqlLayerConnection {
  /** The connection. */
  readonly database: SqlBase;
  /** Whether the item opened it itself and closes it. */
  readonly isOwned: boolean;
}

/** What `sqlLayerConnections.resolve` needs to know of a layer item. */
export interface SqlLayerConnectionRequest {
  /** The label of the layer in logs and in the name of an owned connection (`knex`). */
  readonly label: string;
  /** The name of the item. */
  readonly name: string;
  /** The options of the driver, or the FQN of its config. */
  readonly source: object | string;
}

/**
 * Makes the connection of a virtual layer's item (`dsr.8.3`): an attached connection of the
 * driver with the same parameters is shared (`dsr.5.5`), otherwise one of its own is opened.
 */
export class SqlLayerConnections {
  /**
   * Builds a connection of the driver outside the pool and without opening it, for a layer that
   * talks to the database through its own library (an ORM): it reads the settings and maps the
   * errors. It is no attach, so outside `attachGuard`.
   * @throws {DeveloperError} the errors of the driver's options and config
   * (`leyyo.sql.missing-options`, `leyyo.sql.no-config`).
   */
  build<B>(
    driver: {
      create(name: string): {
        configure(value: object | string): { readonly $leyyo: { build(): B } };
      };
    },
    name: string,
    source: object | string,
  ): B {
    return sqlBuildScope
      .run(() => driver.create(name))
      .configure(source)
      .$leyyo.build();
  }

  /**
   * Shares or opens the connection of a layer item.
   * @throws {DeveloperError} `leyyo.sql.ambiguous-share` when several attached connections match,
   * the errors of the driver's config and of its connect.
   */
  async resolve(
    driver: SqlLayerDriver,
    request: SqlLayerConnectionRequest,
  ): Promise<SqlLayerConnection> {
    const { label, name } = request;
    // The layer builds these connections for itself: no attach, so outside attachGuard.
    const probe = sqlBuildScope
      .run(() => driver.create(name))
      .configure(request.source)
      .$leyyo.build();
    const wanted = probe.$leyyo.options();
    const matches = sqls
      .list()
      .filter(
        (d) =>
          d.constructor === probe.constructor &&
          isDeepStrictEqual(d.$leyyo.options(), wanted) &&
          d.$leyyo.library === undefined,
      );
    if (matches.length > 1) {
      throw new DeveloperError(
        'leyyo.sql.ambiguous-share',
        `Several SQL connections have the parameters of this ${label}`,
        {
          name,
          connections: matches.map((d) => d.name),
          hint: `A ${label} shares an attached connection with the same parameters and no .native(...); with several it cannot choose one.`,
          fix: `Keep one connection of these parameters (${matches.map((d) => d.name).join(', ')}), or give the others their own .native(...) so the ${label} shares the remaining one.`,
        },
      );
    }
    const shared = matches[0];
    if (shared !== undefined) {
      connectionsLog.info(`A ${label} shares a SQL connection`, {
        [label]: name,
        connection: shared.name,
      });
      return { database: shared, isOwned: false };
    }
    // A connection of its own has a name of its own: under the item's name it would share the
    // state (up or down), the metrics and the hooks of an attached connection of that name.
    const owned = sqlBuildScope
      .run(() => driver.create(`${label}-${name}`))
      .configure(wanted)
      .$leyyo.build();
    await owned.connect();
    return { database: owned, isOwned: true };
  }
}

/** Makes the connections of the virtual layers' items. */
export const sqlLayerConnections = new SqlLayerConnections();

/**
 * Makes one developer error of a layer from the message and the params the base builds; the layer
 * gives the key as a literal (`err.2.4`): `(message, params) => new DeveloperError('leyyo.sql.knex.not-found', message, params)`.
 */
export type SqlLayerErrorOf = (message: string, params: ErrorParams) => DeveloperError;

/** The developer errors of a virtual layer, each with the layer's own key. */
export interface SqlLayerErrors {
  /** `.not-found`: no item of the name. */
  readonly notFound: SqlLayerErrorOf;
  /** `.duplicate-name`: an item of the name is already attached. */
  readonly duplicateName: SqlLayerErrorOf;
  /** `.duplicate-type`: a database type of the name is already registered. */
  readonly duplicateType: SqlLayerErrorOf;
  /** `.unknown-type`: no database type of the name. */
  readonly unknownType: SqlLayerErrorOf;
  /** `.repeated-option`: a step of the setup was given twice. */
  readonly repeatedOption: SqlLayerErrorOf;
  /** `.attached`: the setup was already attached. */
  readonly attached: SqlLayerErrorOf;
  /** `.missing-options`: the setup was attached without `.configure(...)`. */
  readonly missingOptions: SqlLayerErrorOf;
  /** `.not-resolved`: the connection was asked for before bootstrap. */
  readonly notResolved: SqlLayerErrorOf;
  /** `.missing-driver`: the driver of the type could not be loaded. */
  readonly missingDriver: SqlLayerErrorOf;
}

/** What a virtual layer is called in its messages and logs, and its developer errors. */
export interface SqlLayerSpec {
  /** The label in logs, the `attachGuard` kind and the prefix of an owned connection (`knex`). */
  readonly label: string;
  /** What one item is called in messages (`knex`, `Kysely instance`). */
  readonly noun: string;
  /** The class of the items (`SqlKnex`). */
  readonly className: string;
  /** The exported pool (`knexes`). */
  readonly poolName: string;
  /** The exported type registry (`sqlKnexTypes`). */
  readonly registryName: string;
  /** The package of the layer (`@leyyo/sql-knex`). */
  readonly owner: string;
  /** The developer errors, with the layer's own keys. */
  readonly errors: SqlLayerErrors;
}

/**
 * The members of `SqlLayerPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
export interface SqlLayerPoolLeyyo<T extends SqlLayerItem> {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;
  /**
   * Adds an attached item.
   * @throws {DeveloperError} the layer's `duplicate-name` error.
   */
  add(setup: object, item: T): void;
  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * item.
   */
  verify(): Promise<void>;
  /** Closes the connections the items own; a failure is logged, never thrown. */
  close(): Promise<void>;
}

/**
 * The pool of the items of a virtual layer (`dsr.8.1`), by name: what the layers share. A layer
 * extends it with its item type and its spec.
 */
export class SqlLayerPool<T extends SqlLayerItem> {
  private readonly _items = new Map<string, T>();
  private _view: SqlLayerPoolLeyyo<T> | undefined;
  private readonly _pending = new Set<object>();
  private readonly _spec: SqlLayerSpec;

  /** Takes the spec of the layer: its names and errors. */
  constructor(spec: SqlLayerSpec) {
    this._spec = spec;
  }

  /**
   * The item of the name (`main` when none is given).
   * @throws {DeveloperError} the layer's `not-found` error when there is none.
   */
  get(name = DEFAULT_NAME): T {
    const found = this._items.get(name);
    if (found === undefined) {
      const { noun, className, errors } = this._spec;
      const known = [...this._items.keys()];
      throw errors.notFound(`No ${noun} of this name`, {
        name,
        hint: `The pool holds only attached ${noun} items, by name (main without one); setups left without .attach() are attached at bootstrap.`,
        fix: `Create the setup under this name: ${className}.named('${name}').configure('postgres'), or ask for an attached name (${known.join(', ') || 'none'}); read it after bootstrap.`,
      });
    }
    return found;
  }

  /** The item of the name, or `undefined`. */
  find(name = DEFAULT_NAME): T | undefined {
    return this._items.get(name);
  }

  /** Every item, in the order they were attached. */
  list(): T[] {
    return [...this._items.values()];
  }

  /** Only for tests: forgets every item and setup. */
  $testReset(): void {
    this._items.clear();
    this._pending.clear();
  }

  /**
   * Members only leyyo packages use: the setups and the host of a layer.
   * @internal
   */
  get $leyyo(): SqlLayerPoolLeyyo<T> {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      add: (setup, item) => {
        this._add(setup, item);
      },
      verify: () => this._verify(),
      close: () => this._close(),
    };
    return this._view;
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached item.
   * @throws {DeveloperError} the layer's `duplicate-name` error.
   */
  private _add(setup: object, item: T): void {
    this._pending.delete(setup);
    if (this._items.has(item.name)) {
      const { noun, className, errors } = this._spec;
      throw errors.duplicateName(`A ${noun} of this name is already attached`, {
        name: item.name,
        hint: `Every ${noun} is found by its name; a second one with the same name could not be found again.`,
        fix: `Create the "${item.name}" setup once, or give the second one another name: ${className}.named('other-name').configure(...).`,
      });
    }
    this._items.set(item.name, item);
  }

  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * item.
   * @throws {DeveloperError} the errors of `attach()` and of the items' `resolve`.
   */
  private async _verify(): Promise<void> {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
    await Promise.all([...this._items.values()].map((i) => i.resolve()));
  }

  /**
   * Closes the connections the items own; one that fails does not keep the others open, and its
   * error is logged as a warning.
   */
  private async _close(): Promise<void> {
    const label = this._spec.label;
    const list = [...this._items.values()];
    const results = await Promise.allSettled(list.map((i) => i.close()));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        poolLog.warn('A connection of a layer failed to close', r.reason, {
          layer: label,
          [label]: list[index]?.name,
        });
      }
    });
  }
}

/** What a virtual layer knows of a database type; a layer's entry adds its own fields. */
export interface SqlLayerTypeEntry {
  /** The FQN of the driver's config, read when `.configure(type)` gives no options. */
  readonly config: string;
  /** The npm package of the driver, named when it is not installed. */
  readonly packageName: string;
  /** Loads the driver at bootstrap; the driver is an optional peer of the layer. */
  readonly load: () => Promise<SqlLayerDriver>;
}

/**
 * The database types of a virtual layer, by name: `sqlKnexTypes.register('cockroachdb', ...)`.
 * Each layer creates one with its entry type.
 */
export class SqlLayerTypeRegistry<E extends SqlLayerTypeEntry> {
  private readonly _entries = new Map<string, E>();
  private readonly _spec: SqlLayerSpec;

  /** Takes the spec of the layer: its names and errors. */
  constructor(spec: SqlLayerSpec) {
    this._spec = spec;
  }

  /**
   * Adds a type; a package does it for its own driver (leyyo/newsql-mono). It is not an attach:
   * it creates nothing.
   * @throws {DeveloperError} the layer's `duplicate-type` error.
   */
  register(type: string, entry: E): void {
    if (this._entries.has(type)) {
      const { noun, registryName, errors } = this._spec;
      throw errors.duplicateType(`A ${noun} database type of this name is already registered`, {
        type,
        hint: `A type name picks one driver for every ${noun} of the process; a second registration would replace the driver silently.`,
        fix: `Register "${type}" once (a package registers its own type when it is imported), or register yours under another name: ${registryName}.register('my-${type}', { ... }).`,
      });
    }
    this._entries.set(type, entry);
  }

  /** The entry of a type, or `undefined`. */
  find(type: string): E | undefined {
    return this._entries.get(type);
  }

  /** The registered type names. */
  list(): string[] {
    return [...this._entries.keys()];
  }
}

/** What `.configure(...)` of a layer setup was given: the database type and its options, if any. */
export interface SqlLayerGiven<E extends SqlLayerTypeEntry> {
  /** The name of the database type. */
  readonly type: string;
  /** The registered entry of the type. */
  readonly entry: E;
  /** The options of the driver, or `undefined` to read its config. */
  readonly options: object | undefined;
}

/** What the setup of a virtual layer works with: the layer's spec, pool and types, and its items. */
export interface SqlLayerParts<E extends SqlLayerTypeEntry, N, I extends SqlLayerItem> {
  /** The names and errors of the layer. */
  readonly spec: SqlLayerSpec;
  /** The pool of the layer, by its `$leyyo` view. */
  readonly pool: { readonly $leyyo: SqlLayerPoolLeyyo<I> };
  /** The database types of the layer. */
  readonly types: SqlLayerTypeRegistry<E>;
  /** Creates an item at `.attach()`. */
  readonly create: (name: string, given: SqlLayerGiven<E>, native: N | undefined) => I;
}

/**
 * The setup of a virtual layer's item: `.configure(type, options?)` (required), `.native(...)`
 * (optional), `.attach()`. Each method is called at most once; a setup is attached once, and one
 * never attached stops the start. `M` maps each type name to its options, `E` is the layer's type
 * entry, `N` its own config, `I` its item.
 */
export class SqlLayerSetup<
  M extends object,
  E extends SqlLayerTypeEntry,
  N extends object,
  I extends SqlLayerItem,
> {
  private readonly _name: string;
  private readonly _parts: SqlLayerParts<E, N, I>;
  private _given: SqlLayerGiven<E> | undefined;
  private _native: N | undefined;
  private _isUsed = false;

  /** Takes the name given to `create` and the parts of the layer. */
  constructor(name: string | undefined, parts: SqlLayerParts<E, N, I>) {
    this._name = name ?? DEFAULT_NAME;
    this._parts = parts;
    this._checkAttach();
    parts.pool.$leyyo.track(this);
  }

  /**
   * The database type and its options. Without options the driver's config is read at bootstrap
   * (`.configure('postgres')` reads `SQL_POSTGRES_*`, an item named `reports`
   * `SQL_POSTGRES_REPORTS_*`).
   * @throws {DeveloperError} the layer's `unknown-type`, `repeated-option` and `attached` errors.
   */
  configure<T extends Extract<keyof M, string>>(type: T, options?: M[T]): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    const { spec, types } = this._parts;
    const entry = types.find(type);
    if (entry === undefined) {
      throw spec.errors.unknownType(`No ${spec.noun} database type of this name`, {
        type,
        known: types.list(),
        hint: `A ${spec.noun} runs on a registered database type, which names the driver package to load at bootstrap.`,
        fix: `Use one of the registered types: ${types.list().join(', ')}.\nA type of another package is registered by importing that package first; your own one with ${spec.registryName}.register('${type}', { ... }).`,
      });
    }
    this._given = { type, entry, options: options as object | undefined };
    return this;
  }

  /**
   * The layer's own config.
   * @throws {DeveloperError} the layer's `repeated-option` and `attached` errors.
   */
  native(options: N): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = options;
    return this;
  }

  /**
   * Creates the item and adds it to the pool; its connection is opened or shared at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), the layer's `missing-options` error
   * without `.configure(...)`, its `attached` and `duplicate-name` errors, `leyyo.sql.invalid-name`.
   */
  attach(): I {
    this._assertOpen();
    this._checkAttach();
    const given = this._given;
    if (given === undefined) {
      const { noun, className } = this._parts.spec;
      throw this._parts.spec.errors.missingOptions(
        `A ${noun} setup needs .configure(...) before .attach()`,
        {
          name: this._name,
          method: 'configure',
          hint: `A ${noun} needs its database type, and the options or the driver config to read.`,
          fix: `Configure the "${this._name}" setup before it is attached: .configure('postgres') reads SQL_POSTGRES_*; .configure('postgres', { host, database, user, ... }) takes the options.\nOr start with the static form: ${className}.named('${this._name}').configure('postgres').`,
        },
      );
    }
    this._isUsed = true;
    const item = this._parts.create(this._name, given, this._native);
    this._parts.pool.$leyyo.add(this, item);
    return item;
  }

  /**
   * Refuses an attach of another package. The frames of the layer's package are skipped, and the
   * frames of `@leyyo/sql` in a row under the check (this class), as the creator's.
   */
  private _checkAttach(): void {
    const { label, owner } = this._parts.spec;
    attachGuard.check({ kind: label, name: this._name, owner, skipCreator: true });
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      const { noun } = this._parts.spec;
      throw this._parts.spec.errors.repeatedOption(
        `.${method}() can be called once on a ${noun} setup`,
        {
          name: this._name,
          method,
          hint: `Each step of a ${noun} setup is given once; a second call would silently replace the first.`,
          fix: `Call .${method}(...) once on the "${this._name}" setup, with everything in that one call; for a second ${noun} create another setup with another name.`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      const { noun, className } = this._parts.spec;
      throw this._parts.spec.errors.attached(
        `This ${noun} setup is already attached; create a new one`,
        {
          name: this._name,
          hint: `A setup builds its ${noun} once, at .attach() or at bootstrap; changing it afterwards would not reach it.`,
          fix: `Call .configure(...) and .native(...) before .attach() on the "${this._name}" setup; for another ${noun} create a new setup: ${className}.named('other-name').configure(...).`,
        },
      );
    }
  }
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * An item of a virtual layer on a SQL database of a type: its name, its type and its connection,
 * which it loads the type's driver for and opens or shares at bootstrap. A layer's item extends it
 * with its library (`SqlKnex`, `SqlKysely`).
 */
export class SqlLayerItemBase<E extends SqlLayerTypeEntry, N> implements SqlLayerItem {
  /** The name of the item, unique among the items of its layer. */
  readonly name: string;
  /** The database type, e.g. `postgres`. */
  readonly type: string;
  /** The entry of the database type. */
  protected readonly entry: E;
  /** The layer's own config, from `.native(...)`. */
  protected readonly options: N;
  private readonly _spec: SqlLayerSpec;
  private readonly _source: object | undefined;
  private _database: SqlBase | undefined;
  private _isOwned = false;

  /**
   * Created by the layer's setup at `.attach()`; never call it yourself.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  constructor(name: string, given: SqlLayerGiven<E>, options: N, spec: SqlLayerSpec) {
    if (!NAME.test(name)) {
      throw new DeveloperError('leyyo.sql.invalid-name', `A ${spec.noun} name is kebab-case`, {
        name,
        hint: `A ${spec.noun} name is a lookup key and the name of its own SQL connection (config prefix SQL_{DRIVER}_{NAME}_*); kebab-case keeps one form.`,
        fix: `Give the setup a kebab-case name: ${spec.className}.named('orders-admin').configure('postgres'), or ${spec.className}.configure('postgres') for main.`,
      });
    }
    this.name = name;
    this.type = given.type;
    this.entry = given.entry;
    this.options = options;
    this._source = given.options;
    this._spec = spec;
  }

  /**
   * The SQL connection of the item: its own, or the attached one it shares.
   * @throws {DeveloperError} the layer's `not-resolved` error before bootstrap.
   */
  get database(): SqlBase {
    if (this._database === undefined) {
      const { noun, poolName, errors } = this._spec;
      throw errors.notResolved(
        `The SQL connection of a ${noun} is known once the application starts`,
        {
          name: this.name,
          hint: `The ${noun} loads its driver and opens or shares its SQL connection at bootstrap, after the config is loaded.`,
          fix: `Use the ${noun} in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: ${poolName}.get('${this.name}').database.`,
        },
      );
    }
    return this._database;
  }

  /** Whether the item opened its connection itself, instead of sharing an attached one. */
  get isOwned(): boolean {
    return this._isOwned;
  }

  /**
   * Loads the driver of the type and makes the connection: an attached connection of the driver
   * with the same parameters (options and `.native(...)`) is shared, otherwise the item opens one
   * of its own. The layer's host calls it at bootstrap, after the config is loaded.
   * @throws {DeveloperError} the layer's `missing-driver` error when the driver is not installed,
   * `leyyo.sql.ambiguous-share` when several attached connections match, the errors of the
   * driver's config and of its connect.
   */
  async resolve(): Promise<void> {
    if (this._database !== undefined) {
      return;
    }
    const { label, noun, errors } = this._spec;
    let driver;
    try {
      driver = await this.entry.load();
    } catch (e) {
      throw errors.missingDriver(
        `The ${noun} type ${this.type} needs ${this.entry.packageName}; install it`,
        {
          name: this.name,
          type: this.type,
          packageName: this.entry.packageName,
          reason: e instanceof Error ? e.message : String(e),
          hint: 'The drivers are optional peer dependencies; only the driver of a type in use is installed, and it is loaded at bootstrap.',
          fix: `npm install ${this.entry.packageName}\nIf it is installed, the reason param says why it did not load.`,
        },
      );
    }
    const connection = await sqlLayerConnections.resolve(driver, {
      label,
      name: this.name,
      source: this._source ?? this.entry.config,
    });
    this._database = connection.database;
    this._isOwned = connection.isOwned;
  }

  /** Closes the connection the item owns; a shared one is closed by its own lifecycle. */
  async close(): Promise<void> {
    if (this._isOwned) {
      await this._database?.close();
    }
  }
}
