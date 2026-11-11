import {
  BaseError,
  connections,
  DeveloperError,
  sourceHookTool,
  sourceSettings,
  type HookSet,
  type SourceSettings,
} from '@leyyo/core';
import {
  SqlDatabaseError,
  SqlRaisedError,
  SqlUnavailableError,
  type SqlErrorClass,
} from './errors.ts';
import { sqlHooks, type SqlHook } from './hooks.ts';
import { sqlMetrics, type SqlQueryResult } from './metrics.ts';

/**
 * The parameters of a statement, written as the database writes them: an array for positional
 * ones (`$1`, `?`), an object for named ones (`@name`, `:name`).
 */
export type SqlParams = readonly unknown[] | Readonly<Record<string, unknown>>;

/** What `execute` gives back, the same for every driver. */
export interface SqlResult<R = Record<string, unknown>> {
  /** The rows as the library gives them; empty for a statement that returns none. */
  readonly rows: R[];
  /** The rows inserted, updated or deleted; `0` for a select. */
  readonly affected: number;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The name of a connection created without one. */
export const SQL_DEFAULT_NAME = 'main';

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type SqlSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`), e.g. `@leyyo/sql-knex` to
 * share an attached connection.
 * @internal
 */
export interface SqlBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Gives the connection the hooks of its own (`.hook(...)` of its setup); its setup calls it
   * before the connection opens.
   */
  setHooks(own: HookSet<SqlHook>): void;
}

/**
 * A named connection to a SQL database, usually a pool. Drivers extend it with the type of their
 * library's client (`N`), their options interface (`O`) and their config interface (`C`, the
 * options by default); the lifecycle opens it at bootstrap and closes it at shutdown.
 */
export abstract class SqlBase<N = unknown, O extends object = object, C extends object = O> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /** The name of the connection, unique among the SQL connections of the process. */
  readonly name: string;
  /** The driver, e.g. `postgres`. */
  readonly tech: string;
  private _native: N | undefined;
  private readonly _settings: SqlSettings<O, C>;
  private readonly _libraryGiven: unknown;
  private _resolved: O | undefined;
  private _leyyo: SqlBaseLeyyo<O> | undefined;
  private _openedAt: number | undefined;
  private _ownHooks: HookSet<SqlHook> | undefined;

  /**
   * Takes the driver, the name, where the settings come from and what `.native(...)` gave.
   * @throws {DeveloperError} `leyyo.sql.invalid-name`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: SqlSettings<O, C>,
    library?: unknown,
  ) {
    const given = name ?? SQL_DEFAULT_NAME;
    if (!NAME.test(given)) {
      const driver = new.target.name;
      throw new DeveloperError('leyyo.sql.invalid-name', 'A SQL connection name is kebab-case', {
        name: given,
        driver,
        hint: 'Connection names are lookup keys, config prefixes (SQL_{DRIVER}_{NAME}_*), health check names and metric labels; kebab-case keeps one form.',
        fix: `Give the setup a kebab-case name: ${driver}.named('orders-admin').configure(...), or ${driver}.configure(...) for main.`,
      });
    }
    this.tech = tech;
    this.name = given;
    this._settings = settings;
    this._libraryGiven = library;
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): SqlBaseLeyyo<O> {
    this._leyyo ??= {
      options: () => this._options(),
      library: this._libraryGiven,
      setHooks: (own) => {
        this._ownHooks = own;
      },
    };
    return this._leyyo;
  }

  /**
   * The client of the driver's library (a pool, a database handle), for what Leyyo does not offer.
   * @throws {DeveloperError} `leyyo.sql.not-open` before the connection is open.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.sql.not-open',
        'The native client exists once the connection is open',
        {
          database: this.name,
          hint: 'The lifecycle opens the connection at bootstrap and closes it at shutdown; before and after, there is no native client.',
          fix: `Read native in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: sqls.get(${this.constructor.name}, '${this.name}').native.\nIn a script without the lifecycle, call await connection.connect() first.`,
        },
      );
    }
    return this._native;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /**
   * Opens the connection; the lifecycle calls it at bootstrap. Does nothing when it is open. A
   * config section given to `.configure(...)` is read here, after the config is loaded. Once it is
   * open, the hooks are told (`opened`), without waiting for them: the connection's own
   * (`.hook(...)` of its setup) when it has any, else those of `sqls.hook(...)` and of every data
   * source.
   * @throws {ConfigLoadError} when the section's values are missing or wrong,
   * {DeveloperError} `leyyo.sql.wrong-config` when the reference names another section,
   * {SqlUnavailableError} and the other error classes, mapped from the library's error.
   */
  async connect(): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    const options = this._options();
    try {
      this._native = await this.open(options);
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    this._openedAt = Date.now();
    sourceHookTool.opened(sqlHooks, {
      area: 'sql',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._settings,
      options,
      library: this._libraryGiven,
      own: this._ownHooks,
    });
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. The
   * same hooks as at `connect` are told (`closed`), without waiting for them.
   * @throws {SqlDatabaseError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      // The connection counts as closed even when the library failed to close it.
      this._closed();
    }
  }

  /**
   * Runs one statement with its parameters on a connection of the pool.
   * @throws {SqlUnavailableError} when the connection is not open, and the other error classes,
   * mapped from the library's error.
   */
  async execute<R = Record<string, unknown>>(
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const startedAt = performance.now();
    let result: SqlQueryResult = 'error';
    try {
      const answer = await this._execute<R>(sql, params, true);
      result = 'ok';
      return answer;
    } finally {
      sqlMetrics.executed(this.name, result, (performance.now() - startedAt) / 1000);
    }
  }

  /**
   * The health check of the database: runs `pingSql` on a connection of the pool; not measured.
   * @throws {SqlUnavailableError} when the connection is not open, and the other error classes,
   * mapped from the library's error.
   */
  async ping(): Promise<void> {
    await this._execute(this.pingSql);
  }

  /** The statement of `ping`; `SELECT 1` by default, a driver whose SQL needs more changes it. */
  protected readonly pingSql: string = 'SELECT 1';

  /**
   * Runs a statement and tells the state of an optional connection the result; while it is down,
   * a statement (not the ping, which tells whether it is back) fails at once.
   */
  private async _execute<R>(
    sql: string,
    params?: SqlParams,
    isStatement = false,
  ): Promise<SqlResult<R>> {
    const connection = connections.find('sql', this.name);
    if (isStatement) {
      connection?.assertUp();
    }
    try {
      const native = this._native;
      if (native === undefined) {
        throw new SqlUnavailableError({ database: this.name, op: 'execute' });
      }
      const result = await this.run<R>(native, sql, params);
      connection?.report();
      return result;
    } catch (e) {
      const error = this.mapError(e, 'execute');
      connection?.report(error);
      throw error;
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the platform comes back as it is.
   */
  mapError(e: unknown, op = 'execute'): BaseError {
    if (e instanceof BaseError) {
      return e;
    }
    const cls = this.errorClassOf(e) ?? SqlDatabaseError;
    const constraint = this.constraintOf(e);
    const params = {
      database: this.name,
      op,
      ...(constraint === undefined ? {} : { constraint }),
    };
    const raised = cls === SqlRaisedError ? this.raisedMessageOf(e) : undefined;
    if (raised !== undefined && raised !== '') {
      return SqlRaisedError.from(e, raised, params);
    }
    return cls.from(e, params);
  }

  /**
   * The constraint that failed, when the library tells it; the `constraint` field of the error by
   * default (pg, mysql2).
   */
  protected constraintOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('constraint' in e)) {
      return undefined;
    }
    return typeof e.constraint === 'string' ? e.constraint : undefined;
  }

  /**
   * The message of an error the database code raised on purpose; the message of the error by
   * default. A driver strips what the library adds around it (codes, stack lines).
   */
  protected raisedMessageOf(e: unknown): string | undefined {
    return e instanceof Error ? e.message : undefined;
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /** Tells the hooks that the connection closed, with how long it was open. */
  private _closed(): void {
    const openedAt = this._openedAt;
    this._openedAt = undefined;
    if (openedAt !== undefined) {
      sourceHookTool.closed(sqlHooks, {
        area: 'sql',
        tech: this.tech,
        name: this.name,
        openedAt,
        own: this._ownHooks,
      });
    }
  }

  /** The options, resolved once. */
  private _options(): O {
    this._resolved ??= this._optionsOf(this._settings);
    return this._resolved;
  }

  private _optionsOf(settings: SqlSettings<O, C>): O {
    const read = sourceSettings.read(settings, { area: 'sql', name: this.name });
    return 'options' in read ? read.options : this.toOptions(read.config);
  }

  /** Creates the client of the library from the options and checks that the database answers. */
  protected abstract open(options: O): Promise<N>;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Runs one statement. */
  protected abstract run<R>(native: N, sql: string, params?: SqlParams): Promise<SqlResult<R>>;
  /** The error class of a library error; `undefined` for `SqlDatabaseError`. */
  protected abstract errorClassOf(e: unknown): SqlErrorClass | undefined;
}
