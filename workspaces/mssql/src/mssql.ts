import { logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlConstraintError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
} from '@leyyo/sql';
import mssql from 'mssql';
import type { config as MssqlConfig, ConnectionPool } from 'mssql';
import { SqlMssqlConfig, type SqlMssqlOptions } from './config/mssql.config.ts';

/**
 * The setup of `SqlMssql`: `.configure(...)`, `.native(...)` with the config of mssql
 * (`options.instanceName`, `options.trustServerCertificate`, `authentication`, ...), `.attach()`.
 */
export class SqlMssqlSetup extends SqlSetup<
  SqlMssql,
  SqlMssqlOptions,
  SqlMssqlOptions,
  Partial<MssqlConfig>
> {}

/** Error numbers of SQL Server. */
const NUMBERS: Readonly<Record<number, SqlErrorClass>> = {
  // unique constraint, unique index, foreign key or check, null into a NOT NULL column
  2627: SqlConstraintError,
  2601: SqlConstraintError,
  547: SqlConstraintError,
  515: SqlConstraintError,
  // deadlock victim, snapshot update conflict
  1205: SqlDeadlockError,
  3960: SqlDeadlockError,
  // login failed, the database of the login cannot be opened
  18456: SqlAuthenticationError,
  18452: SqlAuthenticationError,
  18486: SqlAuthenticationError,
  18487: SqlAuthenticationError,
  4060: SqlAuthenticationError,
  // lock request timeout, the server is shutting down or paused
  1222: SqlUnavailableError,
  6005: SqlUnavailableError,
  17142: SqlUnavailableError,
  // syntax, unknown column, object or procedure, conversion, truncation, overflow, undeclared
  // variable
  102: SqlQueryError,
  156: SqlQueryError,
  207: SqlQueryError,
  208: SqlQueryError,
  2812: SqlQueryError,
  137: SqlQueryError,
  241: SqlQueryError,
  245: SqlQueryError,
  8114: SqlQueryError,
  8115: SqlQueryError,
  8152: SqlQueryError,
  2628: SqlQueryError,
  8134: SqlQueryError,
};

/** User errors start here: `THROW 50001, ...`, `RAISERROR('...', 16, 1)` (50000). */
const FIRST_USER_NUMBER = 50000;

/** Codes of mssql for a connection that could not be made, broke or timed out. */
const UNAVAILABLE_CODES = new Set([
  'ETIMEOUT',
  'ESOCKET',
  'ECONNCLOSED',
  'EINSTLOOKUP',
  'ENOTOPEN',
  'ENOCONN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
]);

/** Where SQL Server names the constraint in its message. */
const CONSTRAINT_MESSAGES = [/constraint ['"]([^'"]+)['"]/i, /unique index '([^']+)'/i];

/**
 * A Microsoft SQL Server (or Azure SQL) database through an mssql connection pool:
 * `SqlMssql.create().configure(SQL_MSSQL_CONFIG).attach()` reads `SQL_MSSQL_*`,
 * `.configure({ host, database, user, password })` takes the options. Parameters are named,
 * `@name` (an object); an array binds `@p0`, `@p1`, ...
 */
export class SqlMssql extends SqlBase<ConnectionPool, SqlMssqlOptions> {
  private readonly _library: Partial<MssqlConfig>;

  /** The setup of an MSSQL database. */
  static create(name?: string): SqlMssqlSetup {
    return new SqlMssqlSetup(
      name,
      (settings, n, library) => new SqlMssql(n, settings, library),
      SqlMssqlConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlMssqlOptions, SqlMssqlOptions>,
    library: Partial<MssqlConfig> | undefined,
  ) {
    super('mssql', name, settings, library);
    this._library = library ?? {};
  }

  protected async open(options: SqlMssqlOptions): Promise<ConnectionPool> {
    const pool = new mssql.ConnectionPool(this._configOf(options));
    // A connection of the pool that breaks emits on the pool; without a listener the process
    // would exit.
    pool.on('error', (e: unknown) => {
      logger.named(this).warn('An MSSQL connection failed', this.mapError(e, 'idle'));
    });
    try {
      await pool.connect();
    } catch (e) {
      await pool.close().catch(() => undefined);
      throw e;
    }
    return pool;
  }

  protected async shut(native: ConnectionPool): Promise<void> {
    await native.close();
  }

  protected async run<R>(
    native: ConnectionPool,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const request = native.request();
    const entries = Array.isArray(params)
      ? (params as readonly unknown[]).map((v, index): [string, unknown] => [
          `p${String(index)}`,
          v,
        ])
      : Object.entries(params ?? {});
    for (const [key, value] of entries) {
      request.input(key, value);
    }
    const result = await request.query(sql);
    // A statement that returns rows has a record set; the others only count the affected rows.
    const [rows] = result.recordsets as unknown as R[][];
    if (rows !== undefined) {
      return { rows, affected: 0 };
    }
    return { rows: [], affected: result.rowsAffected.reduce((a, b) => a + b, 0) };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const num = this._fieldOf(e, 'number');
    if (typeof num === 'number') {
      return num >= FIRST_USER_NUMBER ? SqlRaisedError : NUMBERS[num];
    }
    const code = this._fieldOf(e, 'code');
    if (code === 'ELOGIN') {
      return SqlAuthenticationError;
    }
    if (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  protected override constraintOf(e: unknown): string | undefined {
    if (!(e instanceof Error) || this.errorClassOf(e) !== SqlConstraintError) {
      return undefined;
    }
    for (const pattern of CONSTRAINT_MESSAGES) {
      const found = pattern.exec(e.message);
      if (found !== null) {
        return found[1];
      }
    }
    return undefined;
  }

  /** The config: `.native(...)` with the options over it. */
  private _configOf(sql: SqlMssqlOptions): MssqlConfig {
    const own = this._library;
    const leyyo: Partial<MssqlConfig> = {
      server: sql.host,
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.connectTimeoutMs === undefined ? {} : { connectionTimeout: sql.connectTimeoutMs }),
      ...(sql.statementTimeoutMs === undefined ? {} : { requestTimeout: sql.statementTimeoutMs }),
    };
    const pool = {
      ...(sql.pool?.min === undefined ? {} : { min: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { max: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMillis: sql.pool.idleTimeoutMs }),
    };
    const overridden = [
      ...Object.keys(leyyo).filter((k) => own[k as keyof MssqlConfig] !== undefined),
      ...Object.keys(pool)
        .filter((k) => own.pool?.[k as keyof typeof pool] !== undefined)
        .map((k) => `pool.${k}`),
      ...(sql.ssl !== undefined && own.options?.encrypt !== undefined ? ['options.encrypt'] : []),
    ];
    if (overridden.length > 0) {
      logger.named(this).warn('Options of .native(...) are overridden by the options', {
        database: this.name,
        options: overridden,
      });
    }
    return {
      ...own,
      ...leyyo,
      server: sql.host,
      pool: { ...own.pool, ...pool },
      options: { ...own.options, ...(sql.ssl === undefined ? {} : { encrypt: sql.ssl }) },
    };
  }

  /** A field of an mssql error. */
  private _fieldOf(e: unknown, field: 'number' | 'code'): unknown {
    return typeof e === 'object' && e !== null && field in e
      ? (e as Record<string, unknown>)[field]
      : undefined;
  }
}
