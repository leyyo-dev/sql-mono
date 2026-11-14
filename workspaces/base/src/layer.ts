import { isDeepStrictEqual } from 'node:util';
import { DeveloperError, logger } from '@leyyo/core';
import type { SqlBase } from './base.ts';
import { sqls } from './pool.ts';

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

/** The developer errors of a layer's pool; each layer keeps its own keys. */
export interface SqlLayerPoolErrors {
  /** No item of the name; `known` lists the attached names. */
  notFound(name: string, known: readonly string[]): DeveloperError;
  /** An item of the name is already attached. */
  duplicate(name: string): DeveloperError;
}

/**
 * The pool of the items of a virtual layer (`dsr.8.1`), by name: what the layers share. A layer
 * extends it with its item type, its label (`knex`) and its errors.
 */
export class SqlLayerPool<T extends SqlLayerItem> {
  private readonly _items = new Map<string, T>();
  private readonly _pending = new Set<object>();
  private readonly _label: string;
  private readonly _errors: SqlLayerPoolErrors;

  /** Takes the label of the layer's items in logs (`knex`) and the layer's errors. */
  constructor(label: string, errors: SqlLayerPoolErrors) {
    this._label = label;
    this._errors = errors;
  }

  /**
   * The item of the name (`main` when none is given).
   * @throws {DeveloperError} the layer's `not-found` error when there is none.
   */
  get(name = DEFAULT_NAME): T {
    const found = this._items.get(name);
    if (found === undefined) {
      throw this._errors.notFound(name, [...this._items.keys()]);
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

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached item.
   * @throws {DeveloperError} the layer's `duplicate-name` error.
   */
  add(setup: object, item: T): void {
    this._pending.delete(setup);
    if (this._items.has(item.name)) {
      throw this._errors.duplicate(item.name);
    }
    this._items.set(item.name, item);
  }

  /**
   * Attaches every setup left without `.attach()`, then opens or shares the connection of every
   * item.
   * @throws {DeveloperError} the errors of `attach()` and of the items' `resolve`.
   */
  async verify(): Promise<void> {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
    await Promise.all([...this._items.values()].map((i) => i.resolve()));
  }

  /**
   * Closes the connections the items own; one that fails does not keep the others open, and its
   * error is logged.
   */
  async close(): Promise<void> {
    const list = [...this._items.values()];
    const results = await Promise.allSettled(list.map((i) => i.close()));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        logger.named(this).error(`A connection of a ${this._label} failed to close`, r.reason, {
          [this._label]: list[index]?.name,
        });
      }
    });
  }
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
   * Shares or opens the connection of a layer item.
   * @throws {DeveloperError} `leyyo.sql.ambiguous-share` when several attached connections match,
   * the errors of the driver's config and of its connect.
   */
  async resolve(
    driver: SqlLayerDriver,
    request: SqlLayerConnectionRequest,
  ): Promise<SqlLayerConnection> {
    const { label, name } = request;
    const probe = driver.create(name).configure(request.source).$leyyo.build();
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
      logger.named(this).info(`A ${label} shares a SQL connection`, {
        [label]: name,
        connection: shared.name,
      });
      return { database: shared, isOwned: false };
    }
    // A connection of its own has a name of its own: under the item's name it would share the
    // state (up or down), the metrics and the hooks of an attached connection of that name.
    const owned = driver.create(`${label}-${name}`).configure(wanted).$leyyo.build();
    await owned.connect();
    return { database: owned, isOwned: true };
  }
}

/** Makes the connections of the virtual layers' items. */
export const sqlLayerConnections = new SqlLayerConnections();
