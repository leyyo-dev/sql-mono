import { DeveloperError, logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabase,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlParams,
  type SqlResult,
  type SqlServerOptions,
  type SqlSetupOptions,
} from '@leyyo/sql';
import oracledb from 'oracledb';
import type { BindParameters, InitialiseOptions, Pool, PoolAttributes } from 'oracledb';

/**
 * The options of `.sql(...)` for Oracle: `database` is the service name. With a `connectString`
 * in `.oracle(...)` (an Easy Connect string, a TNS alias) `host` and `database` are not needed.
 */
export type OracleSqlOptions = Omit<SqlServerOptions, 'host' | 'database'> & {
  /** The host of the server; not needed with `.oracle({ connectString })`. */
  readonly host?: string;
  /** The service name; not needed with `.oracle({ connectString })`. */
  readonly database?: string;
};

/** The options of `.instantClient(...)`: oracledb's own, with the folder of Instant Client. */
export type OracleClientOptions = InitialiseOptions & {
  /** The folder of Oracle Instant Client (or of a full Oracle Client), loaded at bootstrap. */
  readonly libDir: string;
};

/** Options an Oracle setup collects, by setup method. */
export interface OracleSetupOptions extends SqlSetupOptions<OracleSqlOptions> {
  readonly oracle?: PoolAttributes;
  readonly instantClient?: OracleClientOptions;
}

/**
 * The setup of `OracleDatabase`: `.sql(...)`, `.oracle(...)`, `.instantClient(...)`, `.attach()`.
 * Without `.instantClient(...)` oracledb runs in thin mode, with nothing to install.
 */
export class OracleSetup extends SqlSetup<OracleDatabase, OracleSqlOptions, OracleSetupOptions> {
  /**
   * The pool attributes of oracledb (`connectString`, `poolIncrement`, `stmtCacheSize`, ...).
   * Where `.sql(...)` sets the same thing, `.sql(...)` wins and a warning is logged at attach.
   */
  oracle(options: PoolAttributes): this {
    return this.set('oracle', options);
  }

  /**
   * Where Oracle Instant Client is, for oracledb's thick mode (`initOracleClient`), which older
   * servers and some features need. The mode belongs to the process: once one connection loads
   * the client, every Oracle connection runs in thick mode, and they all name the same folder.
   */
  instantClient(options: OracleClientOptions): this {
    return this.set('instantClient', options);
  }
}

/**
 * Loads Instant Client once per process; oracledb cannot load a second one, nor switch to thick
 * mode after a thin connection was made.
 */
class InstantClientLoader {
  private _libDir: string | undefined;
  private _isThinUsed = false;

  /** Notes that a connection opens in thin mode; no client can be loaded after it. */
  useThin(): void {
    if (this._libDir === undefined) {
      this._isThinUsed = true;
    }
  }

  /**
   * Switches oracledb to thick mode with the client of the folder.
   * @throws {DeveloperError} `leyyo.sql.oracle.client-dir` when another folder is loaded already,
   * `leyyo.sql.oracle.client-mode` after a thin connection, `leyyo.sql.oracle.client-load` when
   * the client cannot be loaded.
   */
  load(options: OracleClientOptions, database: string): void {
    if (this._libDir !== undefined) {
      if (this._libDir !== options.libDir) {
        throw new DeveloperError(
          'leyyo.sql.oracle.client-dir',
          'Every Oracle connection of a process uses the same Instant Client folder',
          { database, libDir: options.libDir, loaded: this._libDir },
        );
      }
      return;
    }
    if (this._isThinUsed) {
      throw new DeveloperError(
        'leyyo.sql.oracle.client-mode',
        'Instant Client cannot be loaded after an Oracle connection opened in thin mode',
        { database, libDir: options.libDir },
      );
    }
    try {
      oracledb.initOracleClient(options);
    } catch (e) {
      throw new DeveloperError(
        'leyyo.sql.oracle.client-load',
        'Oracle Instant Client could not be loaded from the folder',
        { database, libDir: options.libDir, reason: e instanceof Error ? e.message : String(e) },
      );
    }
    this._libDir = options.libDir;
  }
}

const instantClient = new InstantClientLoader();

/** Error numbers of Oracle (`ORA-nnnnn`). */
const ERROR_NUMS: Readonly<Record<number, SqlErrorClass>> = {
  // unique, check, foreign key (parent missing, child found), NULL into or updated to NOT NULL,
  // a unique index the rows already break (its message names no index)
  1: SqlConstraintError,
  2290: SqlConstraintError,
  2291: SqlConstraintError,
  2292: SqlConstraintError,
  1400: SqlConstraintError,
  1407: SqlConstraintError,
  1452: SqlConstraintError,
  // deadlock, serialization failure
  60: SqlDeadlockError,
  8177: SqlDeadlockError,
  // invalid user or password, account locked or expired, no CREATE SESSION
  1017: SqlAuthenticationError,
  1005: SqlAuthenticationError,
  1045: SqlAuthenticationError,
  28000: SqlAuthenticationError,
  28001: SqlAuthenticationError,
  // end of file on the channel, not connected, connection lost, cancelled, no listener, unknown
  // service, timeouts, starting up, not available, shutting down
  1013: SqlUnavailableError,
  1033: SqlUnavailableError,
  1034: SqlUnavailableError,
  1089: SqlUnavailableError,
  3113: SqlUnavailableError,
  3114: SqlUnavailableError,
  3135: SqlUnavailableError,
  3156: SqlUnavailableError,
  12170: SqlUnavailableError,
  12514: SqlUnavailableError,
  12528: SqlUnavailableError,
  12537: SqlUnavailableError,
  12541: SqlUnavailableError,
  12543: SqlUnavailableError,
  12545: SqlUnavailableError,
  // invalid SQL statement, missing keywords and expressions, invalid identifier, unknown table,
  // invalid number or date, value too large, PL/SQL compilation
  900: SqlQueryError,
  904: SqlQueryError,
  907: SqlQueryError,
  917: SqlQueryError,
  923: SqlQueryError,
  933: SqlQueryError,
  936: SqlQueryError,
  942: SqlQueryError,
  1438: SqlQueryError,
  1722: SqlQueryError,
  1756: SqlQueryError,
  1858: SqlQueryError,
  1861: SqlQueryError,
  6550: SqlQueryError,
  12899: SqlQueryError,
};

/** `RAISE_APPLICATION_ERROR` takes the numbers from 20000 to 20999. */
const USER_NUMS = { first: 20000, last: 20999 };

/** Codes of oracledb and its client for a connection that broke, timed out or was refused. */
const UNAVAILABLE_CODES = new Set([
  'DPI-1010', // not connected
  'DPI-1067', // call timeout
  'DPI-1080', // connection closed
  'NJS-040', // the pool queue timed out
  'NJS-500', // connection broken
  'NJS-503', // connection refused
  'NJS-510', // connect timeout
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
]);

const CODE = /^ORA-(\d{5})/;
const CONSTRAINT = /\((?:[^.()]+\.)?([^.()]+)\)/; // unique constraint (APP.UQ_NAME) violated
const ORA_PREFIX = /^ORA-\d{5}: /;

/**
 * An Oracle database through an oracledb pool:
 * `OracleDatabase.create('main').sql({ host, database, user, password }).attach()`; in thin mode,
 * or in thick mode on Oracle Instant Client with `.instantClient({ libDir })`.
 * Parameters are `:name` (an object) or `:1`, `:2`, ... (an array). Statements commit on their
 * own; transactions go through `native`.
 */
export class OracleDatabase extends SqlDatabase<Pool> {
  private readonly _attributes: PoolAttributes;
  private readonly _client: OracleClientOptions | undefined;
  private readonly _timeoutMs: number | undefined;

  /** The setup of an Oracle database. */
  static create(name?: string): OracleSetup {
    return new OracleSetup(name, (o, n) => new OracleDatabase(n, o));
  }

  /** @throws {DeveloperError} `leyyo.sql.oracle.missing-connect`. */
  protected constructor(name: string | undefined, options: Readonly<OracleSetupOptions>) {
    super('oracle', name);
    this._client = options.instantClient;
    this._attributes = this._attributesOf(options);
    this._timeoutMs = options.sql?.statementTimeoutMs;
  }

  protected async open(): Promise<Pool> {
    if (this._client === undefined) {
      // SqlHost opens every connection at once: the ones that load the client go first.
      await Promise.resolve();
      instantClient.useThin();
    } else {
      instantClient.load(this._client, this.name);
    }
    const pool = await oracledb.createPool(this._attributes);
    try {
      const connection = await pool.getConnection();
      await connection.close();
    } catch (e) {
      await pool.close(0).catch(() => undefined);
      throw e;
    }
    return pool;
  }

  /** Oracle selects from `DUAL`. */
  protected override readonly pingSql: string = 'SELECT 1 FROM DUAL';

  protected async shut(native: Pool): Promise<void> {
    await native.close(10);
  }

  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    const connection = await native.getConnection();
    try {
      if (this._timeoutMs !== undefined) {
        connection.callTimeout = this._timeoutMs;
      }
      const result = await connection.execute<R>(sql, (params ?? []) as BindParameters, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        autoCommit: true,
      });
      if (result.rows !== undefined) {
        return { rows: result.rows, affected: 0 };
      }
      return { rows: [], affected: result.rowsAffected ?? 0 };
    } finally {
      await connection.close();
    }
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const num = this._numOf(e);
    if (num !== undefined) {
      return num >= USER_NUMS.first && num <= USER_NUMS.last ? SqlRaisedError : ERROR_NUMS[num];
    }
    const code = this._fieldOf(e, 'code');
    if (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  protected override constraintOf(e: unknown): string | undefined {
    if (!(e instanceof Error) || this.errorClassOf(e) !== SqlConstraintError) {
      return undefined;
    }
    return CONSTRAINT.exec(e.message)?.[1];
  }

  /** The first line of the message, without its `ORA-2xxxx: ` and the `ORA-06512` stack lines. */
  protected override raisedMessageOf(e: unknown): string | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    return (e.message.split('\n')[0] ?? '').replace(ORA_PREFIX, '');
  }

  /** The pool attributes: `.oracle(...)` with the options of `.sql(...)` over it. */
  private _attributesOf(options: Readonly<OracleSetupOptions>): PoolAttributes {
    const own = options.oracle ?? {};
    // attach() checks that .sql(...) was called.
    const sql: OracleSqlOptions = options.sql ?? { user: '', password: '' };
    const connectString = own.connectString ?? this._connectStringOf(sql);
    const leyyo: PoolAttributes = {
      user: sql.user,
      password: sql.password,
      connectString,
      ...(sql.pool?.min === undefined ? {} : { poolMin: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { poolMax: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { poolTimeout: Math.ceil(sql.pool.idleTimeoutMs / 1000) }),
    };
    const overridden = Object.keys(leyyo).filter(
      (k) => k !== 'connectString' && own[k as keyof PoolAttributes] !== undefined,
    );
    if (overridden.length > 0) {
      logger.named(this).warn('Options of .oracle(...) are overridden by .sql(...)', {
        database: this.name,
        options: overridden,
      });
    }
    return { ...own, ...leyyo };
  }

  /**
   * An Easy Connect string from `.sql(...)`: `[tcps://]host[:port]/service[?connect_timeout=s]`.
   * @throws {DeveloperError} `leyyo.sql.oracle.missing-connect` without a host or a service.
   */
  private _connectStringOf(sql: OracleSqlOptions): string {
    if (sql.host === undefined || sql.database === undefined) {
      throw new DeveloperError(
        'leyyo.sql.oracle.missing-connect',
        'An Oracle setup needs host and database in .sql(...) or connectString in .oracle(...)',
        { database: this.name },
      );
    }
    const scheme = sql.ssl === true ? 'tcps://' : '';
    const port = sql.port === undefined ? '' : `:${String(sql.port)}`;
    const timeout =
      sql.connectTimeoutMs === undefined
        ? ''
        : `?connect_timeout=${String(Math.ceil(sql.connectTimeoutMs / 1000))}`;
    return `${scheme}${sql.host}${port}/${sql.database}${timeout}`;
  }

  /** The Oracle error number: `errorNum`, or the `ORA-nnnnn` the message starts with. */
  private _numOf(e: unknown): number | undefined {
    const num = this._fieldOf(e, 'errorNum');
    if (typeof num === 'number' && num > 0) {
      return num;
    }
    const found = e instanceof Error ? CODE.exec(e.message) : null;
    return found === null ? undefined : Number(found[1]);
  }

  /** A field of an oracledb error. */
  private _fieldOf(e: unknown, field: 'errorNum' | 'code'): unknown {
    return typeof e === 'object' && e !== null && field in e
      ? (e as Record<string, unknown>)[field]
      : undefined;
  }
}
