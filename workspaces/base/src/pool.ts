import { DeveloperError } from '@leyyo/core';
import type { SqlDatabase } from './database.ts';

/**
 * A class of SQL connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface SqlDatabaseClass<D extends SqlDatabase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The SQL connections of the process, by name. */
export interface SqlPool {
  /**
   * The connection of the name (`default` when none is given).
   * @throws {DeveloperError} `leyyo.sql.not-found` when there is none.
   */
  get(name?: string): SqlDatabase;
  /**
   * The connection of the name, typed by its class (`default` when no name is given).
   * @throws {DeveloperError} `leyyo.sql.not-found` when there is none, `leyyo.sql.wrong-class`
   * when it is of another class.
   */
  get<D extends SqlDatabase>(cls: SqlDatabaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): SqlDatabase | undefined;
  /** Every connection, in the order they were attached. */
  list(): SqlDatabase[];
  /** Only for tests: forgets every connection and setup without closing them. */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class SqlPoolImpl implements SqlPool {
  private readonly _databases = new Map<string, SqlDatabase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): SqlDatabase;
  /** The connection of the name, typed by its class. */
  get<D extends SqlDatabase>(cls: SqlDatabaseClass<D>, name?: string): D;
  get<D extends SqlDatabase>(
    clsOrName?: string | SqlDatabaseClass<D>,
    name?: string,
  ): SqlDatabase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? 'default';
    const found = this._databases.get(given);
    if (found === undefined) {
      throw new DeveloperError('leyyo.sql.not-found', 'No SQL connection of this name', {
        name: given,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.sql.wrong-class',
        'The SQL connection of this name is of another class',
        { name: given, expected: cls.name, actual: found.constructor.name },
      );
    }
    return found;
  }

  find(name = 'default'): SqlDatabase | undefined {
    return this._databases.get(name);
  }

  list(): SqlDatabase[] {
    return [...this._databases.values()];
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.sql.duplicate-name`.
   */
  add(setup: object, database: SqlDatabase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.sql.duplicate-name',
        'A SQL connection of this name is already attached',
        { name: database.name },
      );
    }
    this._databases.set(database.name, database);
  }

  /**
   * Stops the start when a setup was created and never attached.
   * @throws {DeveloperError} `leyyo.sql.not-attached`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.sql.not-attached',
        'A SQL setup was created but never attached',
        { count: this._pending.size },
      );
    }
  }
}

/** The SQL connections of the process: `sqls.get('reports')`. */
export const sqls: SqlPool = new SqlPoolImpl();
