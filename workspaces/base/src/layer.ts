import { isDeepStrictEqual } from 'node:util';
import {
  attachGuard,
  connections,
  dataSourcePools,
  DeveloperError,
  logger,
  setupChecks,
  type DataSourcePool,
} from '@leyyo/core';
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
export interface SqlLayerConnections {
  /**
   * Builds a connection of the driver outside the pool and without opening it, for a layer that
   * talks to the database through its own library (an ORM): it reads the settings and maps the
   * errors. It is no attach, so outside `attachGuard`.
   * @throws {DeveloperError} the errors of the driver's options and config
   * (`leyyo.sql.missing-options`, `leyyo.core.config.no-config`).
   */
  build<B>(
    driver: {
      create(name: string): {
        configure(value: object | string): { readonly $leyyo: { build(): B } };
      };
    },
    name: string,
    source: object | string,
  ): B;
  /**
   * Shares or opens the connection of a layer item. A shared connection that is `.optional()` and
   * cannot open is shared all the same, without stopping the start: `connections` tries it again,
   * and the item fails with its unavailable error until it is back.
   * @throws {DeveloperError} `leyyo.sql.ambiguous-share` when several attached connections match,
   * the errors of the driver's config and of its connect.
   */
  resolve(driver: SqlLayerDriver, request: SqlLayerConnectionRequest): Promise<SqlLayerConnection>;
}

class SqlLayerConnectionsImpl implements SqlLayerConnections {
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
          isDeepStrictEqual(this._paramsOf(d.$leyyo.options()), this._paramsOf(wanted)) &&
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
      // The item reads the connection's client when it is made, so a connection left for its
      // first statement opens here, through `connections` when `SqlHost` registered it.
      const connection = connections.find('sql', shared.name);
      if (connection === undefined) {
        await shared.connect();
        return { database: shared, isOwned: false };
      }
      try {
        await connection.ensureOpen();
      } catch (e) {
        // An optional connection that is down never stops the start: `connections` marked it down
        // and tries it again; the item builds its client on its first use once it is back, and
        // fails with the connection's unavailable error until then (`SqlLayerItemBase.assertUp`).
        if (connection.isRequired || e instanceof DeveloperError) {
          throw e;
        }
        connectionsLog.warn(`A ${label} waits for its optional SQL connection`, e, {
          [label]: name,
          connection: shared.name,
        });
      }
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

  /**
   * The connection parameters of options (`dsr.5.5`): all but `eager`, which says when a
   * connection opens, not where it goes.
   */
  private _paramsOf(options: object): object {
    const params: Record<string, unknown> = { ...options };
    delete params['eager'];
    return params;
  }
}

/** Makes the connections of the virtual layers' items. */
export const sqlLayerConnections: SqlLayerConnections = new SqlLayerConnectionsImpl();

/**
 * The developer errors of a virtual layer. The base gives the values; each layer writes its own
 * key, message, `hint` and `fix` as literals (`err.2.4`, `err.2.11`) in its `src/spec.ts`, so the
 * error pages of leyyo/site find every key.
 */
export interface SqlLayerErrors {
  /** `.not-found`: no item of the name; `known` are the attached names. */
  readonly notFound: (name: string, known: readonly string[]) => DeveloperError;
  /** `.duplicate-name`: an item of the name is already attached. */
  readonly duplicateName: (name: string) => DeveloperError;
  /** `.duplicate-type`: a database type of the name is already registered. */
  readonly duplicateType: (type: string) => DeveloperError;
  /** `.unknown-type`: no database type of the name; `known` are the registered types. */
  readonly unknownType: (type: string, known: readonly string[]) => DeveloperError;
  /** `.missing-options`: the setup of the name was attached without `.configure(...)`. */
  readonly missingOptions: (name: string) => DeveloperError;
  /** `.not-resolved`: the connection of the item was asked for before bootstrap. */
  readonly notResolved: (name: string) => DeveloperError;
  /**
   * `.missing-driver`: the driver package of the type could not be loaded; `reason` is the
   * loader's message.
   */
  readonly missingDriver: (
    name: string,
    type: string,
    packageName: string,
    reason: string,
  ) => DeveloperError;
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
  /**
   * Waits for the items attached after `verify` (inside a bootstrap or a ready hook): each opens or
   * shares its connection as it is attached. Called at `ready` and, with `isLast`, at `verify`;
   * from then on an item attached later still resolves at once, its failure logged as an error.
   * @throws {DeveloperError} the errors of the items' `resolve`.
   */
  verifyLate(isLast: boolean): Promise<void>;
  /** Closes the connections the items own; a failure is logged, never thrown. */
  close(): Promise<void>;
}

/**
 * The pool of the items of a virtual layer (`dsr.8.1`), by name: what the layers share. A layer
 * extends it with its item type and its spec.
 */
export class SqlLayerPool<T extends SqlLayerItem> {
  private _view: SqlLayerPoolLeyyo<T> | undefined;
  private readonly _spec: SqlLayerSpec;
  /** The items by name: the data-source pool of `@leyyo/core`, with the layer's errors. */
  private readonly _pool: DataSourcePool<T>;
  /** Whether the host resolved the items attached before it, so one attached now resolves itself. */
  private _isWatching = false;
  /** Whether the start still waits for the late ones (`verifyLate` at `verify` has not run). */
  private _isStarting = true;
  /** The resolves of the items attached after `verify`, not waited for yet. */
  private _late: Promise<void>[] = [];

  /** Takes the spec of the layer: its names and errors. */
  constructor(spec: SqlLayerSpec) {
    this._spec = spec;
    this._pool = dataSourcePools.create<T>({
      errors: {
        notFound: (name, known) => spec.errors.notFound(name, known),
        duplicateName: (item) => spec.errors.duplicateName(item.name),
      },
      // One attached after the host resolved the others resolves as it is attached (record-39).
      onAdd: (item) => {
        this._startLate(item);
      },
    });
  }

  /**
   * The item of the name (`main` when none is given).
   * @throws {DeveloperError} the layer's `not-found` error when there is none.
   */
  get(name = DEFAULT_NAME): T {
    return this._pool.get(name);
  }

  /** The item of the name, or `undefined`. */
  find(name = DEFAULT_NAME): T | undefined {
    return this._pool.find(name);
  }

  /** Every item, in the order they were attached. */
  list(): T[] {
    return this._pool.list();
  }

  /** Only for tests: forgets every item and setup. */
  $testReset(): void {
    this._pool.$testReset();
    this._unwatch();
  }

  /**
   * Members only leyyo packages use: the setups and the host of a layer.
   * @internal
   */
  get $leyyo(): SqlLayerPoolLeyyo<T> {
    this._view ??= {
      track: (setup) => {
        this._pool.$leyyo.track(setup);
      },
      add: (setup, item) => {
        this._pool.$leyyo.add(setup, item);
      },
      verify: () => this._verify(),
      verifyLate: (isLast) => this._verifyLate(isLast),
      close: () => this._close(),
    };
    return this._view;
  }

  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * item.
   * @throws {DeveloperError} the errors of `attach()` and of the items' `resolve`.
   */
  private async _verify(): Promise<void> {
    this._pool.$leyyo.verify();
    const list = this._pool.list();
    // From here on an item resolves as it is attached (record-39).
    this._late = [];
    this._isStarting = true;
    this._isWatching = true;
    await Promise.all(list.map((i) => i.resolve()));
  }

  /**
   * Waits for the items attached after `_verify`; the first failure stops the start. With
   * `isLast` (the `verify` stage) the start ends: a later one logs its failure instead.
   */
  private async _verifyLate(isLast: boolean): Promise<void> {
    try {
      while (this._late.length > 0) {
        const batch = this._late;
        this._late = [];
        const failed = (await Promise.allSettled(batch)).find((r) => r.status === 'rejected');
        if (failed !== undefined) {
          throw failed.reason;
        }
      }
    } finally {
      if (isLast) {
        this._isStarting = false;
      }
    }
  }

  /**
   * Opens or shares the connection of an item attached after `_verify`: at once, so a SQL
   * connection attached before it (at any time) is shared; waited for by `verifyLate` during the
   * start and logged as an error after it.
   */
  private _startLate(item: T): void {
    if (!this._isWatching) {
      return;
    }
    const label = this._spec.label;
    const resolving = item.resolve();
    if (this._isStarting) {
      // `verifyLate` reads the error; this copy keeps one nobody waits for from being unhandled.
      resolving.catch(() => undefined);
      this._late.push(resolving);
      return;
    }
    resolving.catch((e: unknown) => {
      poolLog.error('An item of a layer attached after the start failed to resolve', e, {
        layer: label,
        [label]: item.name,
      });
    });
  }

  /** Ends the late path: an item attached after the shutdown is not resolved. */
  private _unwatch(): void {
    this._isWatching = false;
    this._isStarting = true;
    this._late = [];
  }

  /**
   * Closes the connections the items own; one that fails does not keep the others open, and its
   * error is logged as a warning.
   */
  private async _close(): Promise<void> {
    this._unwatch();
    const label = this._spec.label;
    const list = this._pool.$leyyo.attached();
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
      throw this._spec.errors.duplicateType(type);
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
   * @throws {DeveloperError} the layer's `unknown-type` error, `leyyo.core.setup.repeated-option`,
   * `leyyo.core.setup.attached`.
   */
  configure<T extends Extract<keyof M, string>>(type: T, options?: M[T]): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    const { spec, types } = this._parts;
    const entry = types.find(type);
    if (entry === undefined) {
      throw spec.errors.unknownType(type, types.list());
    }
    this._given = { type, entry, options: options as object | undefined };
    return this;
  }

  /**
   * The layer's own config.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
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
      throw this._parts.spec.errors.missingOptions(this._name);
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
    const { label, className } = this._parts.spec;
    setupChecks.once(value, method, { area: `sql-${label}`, name: this._name, className });
  }

  private _assertOpen(): void {
    const { label, className } = this._parts.spec;
    setupChecks.open(this._isUsed, { area: `sql-${label}`, name: this._name, className });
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
  /** The resolve under way, shared by its callers: the connection is made once. */
  private _resolving: Promise<void> | undefined;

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
      throw this._spec.errors.notResolved(this.name);
    }
    return this._database;
  }

  /**
   * Fails at once with the connection's unavailable error (`SqlUnavailableError`) while an
   * optional connection it shares is known to be down; a layer calls it before it builds its
   * client on the connection, which exists only once the connection is open.
   * @throws {SqlUnavailableError} while the connection is down.
   * @throws {DeveloperError} the layer's `not-resolved` error before bootstrap.
   */
  assertUp(): void {
    connections.find('sql', this.database.name)?.assertUp();
  }

  /** Whether the item opened its connection itself, instead of sharing an attached one. */
  get isOwned(): boolean {
    return this._isOwned;
  }

  /**
   * Loads the driver of the type and makes the connection: an attached connection of the driver
   * with the same parameters (options and `.native(...)`) is shared, otherwise the item opens one
   * of its own. The layer's host calls it at bootstrap, after the config is loaded, and for an
   * item attached later as it is attached; code that attaches one inside a hook and uses it in the
   * same hook awaits it itself. Calls at the same time share one resolve; a failed one may be
   * tried again.
   * @throws {DeveloperError} the layer's `missing-driver` error when the driver is not installed,
   * `leyyo.sql.ambiguous-share` when several attached connections match, the errors of the
   * driver's config and of its connect.
   */
  resolve(): Promise<void> {
    if (this._database !== undefined) {
      return Promise.resolve();
    }
    this._resolving ??= this._resolve().finally(() => {
      this._resolving = undefined;
    });
    return this._resolving;
  }

  /** Loads the driver and makes the connection. */
  private async _resolve(): Promise<void> {
    const { label, errors } = this._spec;
    let driver;
    try {
      driver = await this.entry.load();
    } catch (e) {
      throw errors.missingDriver(
        this.name,
        this.type,
        this.entry.packageName,
        e instanceof Error ? e.message : String(e),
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
