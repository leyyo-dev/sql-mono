import { DeveloperError, type HookAddOptions, type HookTransport, testResets } from '@leyyo/core';
import { SQL_DEFAULT_NAME, type SqlBase } from './base.ts';
import { sqlHooks, type SqlHook } from './hooks.ts';

/**
 * A class of SQL connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface SqlBaseClass<D extends SqlBase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The SQL connections of the process, by name. */
export interface SqlPool {
  /**
   * The connection of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.sql.not-found` when there is none.
   */
  get(name?: string): SqlBase;
  /**
   * The connection of the name, typed by its class (`main` when no name is given).
   * @throws {DeveloperError} `leyyo.sql.not-found` when there is none, `leyyo.sql.wrong-class`
   * when it is of another class.
   */
  get<D extends SqlBase>(cls: SqlBaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): SqlBase | undefined;
  /** Every connection, in the order they were attached. */
  list(): SqlBase[];
  /**
   * Attaches a hook, told when a connection opens and closes: an object of `SqlHook`, or a
   * transport whose `send` takes the events on `sql.opened` and `sql.closed`. With a
   * `digestKey`, secrets of the config (`@Secret()`) go out as digests; without it they are left
   * out. A connection with hooks of its own (`.hook(...)` of its setup) skips this one, unless it
   * was attached with `override`, which replaces them. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(hook: SqlHook | HookTransport, options?: HookAddOptions): void;
  /**
   * Only for tests: forgets every connection, setup and hook without closing them.
   */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: SqlPoolLeyyo;
}

/**
 * The members of `SqlPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
interface SqlPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;

  /** Forgets a setup that was built outside the pool (`SqlSetup.$leyyo.build()`). */
  untrack(setup: object): void;

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.sql.duplicate-name`.
   */
  add(setup: object, database: SqlBase): void;

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  verify(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class SqlPoolImpl implements SqlPool {
  private _view: SqlPoolLeyyo | undefined;

  /**
   * Members only leyyo packages use.
   * @internal
   */
  get $leyyo(): SqlPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      untrack: (setup) => {
        this._untrack(setup);
      },
      add: (setup, database) => {
        this._add(setup, database);
      },
      verify: () => {
        this._verify();
      },
    };
    return this._view;
  }

  private readonly _databases = new Map<string, SqlBase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): SqlBase;
  /** The connection of the name, typed by its class. */
  get<D extends SqlBase>(cls: SqlBaseClass<D>, name?: string): D;
  get<D extends SqlBase>(clsOrName?: string | SqlBaseClass<D>, name?: string): SqlBase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? SQL_DEFAULT_NAME;
    const found = this._databases.get(given);
    if (found === undefined) {
      const attached = [...this._databases.keys()].join(', ') || 'none';
      throw new DeveloperError('leyyo.sql.not-found', 'No SQL connection of this name', {
        name: given,
        hint: 'The pool holds only attached connections, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name, e.g. SqlPostgres.named('${given}').configure(SQL_POSTGRES_CONFIG), or ask for an attached name (${attached}); read it after bootstrap.`,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.sql.wrong-class',
        'The SQL connection of this name is of another class',
        {
          name: given,
          expected: cls.name,
          actual: found.constructor.name,
          hint: 'sqls.get(Class, name) checks that the connection of the name was created by that driver class.',
          fix: `Ask with the driver it was created with: sqls.get(${found.constructor.name}, '${given}'), or ask for the name of a ${cls.name} connection.`,
        },
      );
    }
    return found;
  }

  find(name = SQL_DEFAULT_NAME): SqlBase | undefined {
    return this._databases.get(name);
  }

  list(): SqlBase[] {
    return [...this._databases.values()];
  }

  hook(hook: SqlHook | HookTransport, options?: HookAddOptions): void {
    sqlHooks.add(hook, options);
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
    sqlHooks.$testReset();
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`SqlSetup.$leyyo.build()`). */
  private _untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.sql.duplicate-name`.
   */
  private _add(setup: object, database: SqlBase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.sql.duplicate-name',
        'A SQL connection of this name is already attached',
        {
          name: database.name,
          hint: 'SQL connections are told apart by their names across every driver; a second one with the same name could not be found again.',
          fix: `Create the "${database.name}" setup once, or give the second one another name: ${database.constructor.name}.named('other-name').configure(...).`,
        },
      );
    }
    this._databases.set(database.name, database);
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  private _verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

/** The SQL connections of the process: `sqls.get('reports')`. */
export const sqls: SqlPool = new SqlPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql.sqls', () => {
  sqls.$testReset();
});
