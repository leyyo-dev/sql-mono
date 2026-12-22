import { testResets } from '@leyyo/core';
import {
  SqlLayerItemBase,
  SqlLayerPool,
  SqlLayerSetup,
  type SqlLayerGiven,
  type SqlLayerPoolLeyyo,
} from '@leyyo/sql';
import { Kysely, type KyselyConfig } from 'kysely';
import {
  sqlKyselyTypes,
  type SqlKyselyTypeEntry,
  type SqlKyselyType,
  type SqlKyselyTypes,
} from './registry.ts';
import { SqlKyselyJoinDialect } from './join-dialect.ts';
import { KYSELY_SPEC } from './spec.ts';

/** What `.native(...)` takes: Kysely's own config (`plugins`, `log`), without the dialect. */
export type SqlKyselyNative = Omit<KyselyConfig, 'dialect'>;

/** The tables of a database, as Kysely types it: `interface Database { users: UserTable }`. */
export type SqlKyselyDatabase = object;

/** The pool of the kyselies, with the methods the package uses itself; not exported from the package. */
class SqlKyselyPoolImpl extends SqlLayerPool<SqlKysely> implements SqlKyselyPool {
  constructor() {
    super(KYSELY_SPEC);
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
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: SqlLayerPoolLeyyo<SqlKysely>;
}

/** The kyselies of the process: `kyselies.get('reports')`. */
export const kyselies: SqlKyselyPool = new SqlKyselyPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql-kysely.kyselies', () => {
  kyselies.$testReset();
});

/** What `.configure(...)` was given: the database type and its options, if any. */
type SqlKyselyGiven = SqlLayerGiven<SqlKyselyTypeEntry>;

/**
 * The setup of a Kysely instance: `.configure(type, options?)` (required), `.native(...)`
 * (optional), `.attach()`. Each method is called at most once; a setup is attached once, and one
 * never attached stops the start. `.configure('postgres')` without options reads `SQL_POSTGRES_*`
 * at bootstrap (an instance named `reports` `SQL_POSTGRES_REPORTS_*`); `.native(...)` takes
 * Kysely's own config (`plugins`, `log`), the dialect comes from the database type. Its errors are
 * `leyyo.sql.kysely.unknown-type`, `.repeated-option`, `.attached`, `.missing-options` and
 * `.duplicate-name`.
 */
export class SqlKyselySetup extends SqlLayerSetup<
  SqlKyselyTypes,
  SqlKyselyTypeEntry,
  SqlKyselyNative,
  SqlKysely
> {
  /** Takes the name given to `create`. */
  constructor(name: string | undefined) {
    super(name, {
      spec: KYSELY_SPEC,
      pool: kyselies,
      types: sqlKyselyTypes,
      create: (itemName, given, native) => new SqlKysely(itemName, given, native ?? {}),
    });
  }
}

/**
 * Kysely on a SQL database of a type: `SqlKysely.create().configure('postgres').attach()`. At
 * bootstrap it loads the type's driver and opens a connection of its own with it, or shares the
 * connection of an attached one with the same parameters; Kysely runs on that connection's own
 * client (the pool, or the SQLite database) through its dialect, and destroying it never closes the
 * connection.
 */
export class SqlKysely<DB extends SqlKyselyDatabase = SqlKyselyDatabase> extends SqlLayerItemBase<
  SqlKyselyTypeEntry,
  SqlKyselyNative
> {
  private _native: Kysely<DB> | undefined;

  /** The setup of a Kysely instance. */
  static create(name?: string): SqlKyselySetup {
    return new SqlKyselySetup(name);
  }

  /**
   * The setup of the Kysely instance `main`, configured: `SqlKysely.configure('postgres')`. The
   * steps after it chain; `.attach()` is optional, else it is attached when the application starts.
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
    super(name, given, options, KYSELY_SPEC);
  }

  /**
   * The Kysely instance, typed by the tables of the database, created on first use once the
   * connection is open. Inside an open transaction of the connection (`@Transactional`,
   * `database.transaction(...)`) its statements run on that transaction's client and so commit and
   * roll back with it, and its `transaction()` is a savepoint of it.
   * @throws {DeveloperError} `leyyo.sql.kysely.not-resolved` before bootstrap,
   * `leyyo.sql.not-open` while the connection is closed.
   * @throws {SqlUnavailableError} while an optional connection it shares is down; it is built once
   * the connection is back.
   */
  get native(): Kysely<DB> {
    if (this._native === undefined) {
      this.assertUp();
    }
    if (this._native === undefined) {
      const database = this.database;
      const dialect = this.entry.dialectOf(database);
      this._native = new Kysely<DB>({
        ...this.options,
        dialect:
          this.entry.isJoining === true ? new SqlKyselyJoinDialect(dialect, database) : dialect,
      });
    }
    return this._native;
  }

  /**
   * Destroys the Kysely instance and closes the connection it owns; a shared one is closed by its
   * own lifecycle.
   */
  override async close(): Promise<void> {
    const native = this._native;
    this._native = undefined;
    await native?.destroy();
    await super.close();
  }
}
