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
import pg from 'pg';
import type { Pool, PoolConfig } from 'pg';

/** Options a PostgreSQL setup collects, by setup method. */
export interface PostgresSetupOptions extends SqlSetupOptions<SqlServerOptions> {
  readonly pg?: PoolConfig;
}

/** The setup of `PostgresDatabase`: `.sql(...)`, `.pg(...)`, `.attach()`. */
export class PostgresSetup extends SqlSetup<
  PostgresDatabase,
  SqlServerOptions,
  PostgresSetupOptions
> {
  /**
   * The pool options of pg (`ssl` details, `application_name`, ...). Where `.sql(...)` sets the
   * same thing, `.sql(...)` wins and a warning is logged at attach.
   */
  pg(options: PoolConfig): this {
    return this.set('pg', options);
  }
}

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const CODES: Readonly<Record<string, SqlErrorClass>> = {
  P0001: SqlRaisedError,
  '57P01': SqlUnavailableError,
  '57P02': SqlUnavailableError,
  '57P03': SqlUnavailableError,
  '57014': SqlUnavailableError,
  '40P01': SqlDeadlockError,
  '40001': SqlDeadlockError,
};

/** SQLSTATE classes, the first two characters of the code. */
const CODE_CLASSES: Readonly<Record<string, SqlErrorClass>> = {
  '08': SqlUnavailableError,
  '53': SqlUnavailableError,
  '28': SqlAuthenticationError,
  '23': SqlConstraintError,
  '22': SqlQueryError,
  '42': SqlQueryError,
};

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

/** Messages of pg for a connection that broke or could not be made. */
const CONNECTION_MESSAGES = [
  /connection terminated/i,
  /not queryable/i,
  /timeout expired/i,
  /connection timeout/i,
];

const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * A PostgreSQL database through a pg pool:
 * `PostgresDatabase.create('main').sql({ host, database, user, password }).attach()`. Parameters
 * are positional, `$1`, `$2`, ... (an array).
 */
export class PostgresDatabase extends SqlDatabase<Pool> {
  private readonly _config: PoolConfig;

  /** The setup of a PostgreSQL database. */
  static create(name?: string): PostgresSetup {
    return new PostgresSetup(name, (o, n) => new PostgresDatabase(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<PostgresSetupOptions>) {
    super('postgres', name);
    this._config = this._configOf(options);
  }

  protected async open(): Promise<Pool> {
    const pool = new pg.Pool(this._config);
    // An idle client that breaks emits on the pool; without a listener the process would exit.
    pool.on('error', (e) => {
      logger.named(this).warn('An idle PostgreSQL connection failed', this.mapError(e, 'idle'));
    });
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end().catch(() => undefined);
      throw e;
    }
    return pool;
  }

  protected async shut(native: Pool): Promise<void> {
    await native.end();
  }

  protected async run<R>(native: Pool, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.sql.postgres.named-params',
        'PostgreSQL takes positional parameters ($1, $2, ...) as an array',
        { database: this.name },
      );
    }
    const result = await (params === undefined
      ? native.query(sql)
      : native.query(sql, [...(params as readonly unknown[])]));
    const isRead = result.command === 'SELECT';
    return { rows: result.rows as R[], affected: isRead ? 0 : (result.rowCount ?? 0) };
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    const code = this._codeOf(e);
    if (code !== undefined && SQLSTATE.test(code)) {
      return CODES[code] ?? CODE_CLASSES[code.slice(0, 2)];
    }
    if (code !== undefined && NETWORK_CODES.has(code)) {
      return SqlUnavailableError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return SqlUnavailableError;
    }
    return undefined;
  }

  /** The pool config: `.pg(...)` with the options of `.sql(...)` over it. */
  private _configOf(options: Readonly<PostgresSetupOptions>): PoolConfig {
    const own = options.pg ?? {};
    // attach() checks that .sql(...) was called.
    const sql = options.sql ?? { host: '', database: '', user: '', password: '' };
    const leyyo: PoolConfig = {
      host: sql.host,
      database: sql.database,
      user: sql.user,
      password: sql.password,
      ...(sql.port === undefined ? {} : { port: sql.port }),
      ...(sql.pool?.min === undefined ? {} : { min: sql.pool.min }),
      ...(sql.pool?.max === undefined ? {} : { max: sql.pool.max }),
      ...(sql.pool?.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMillis: sql.pool.idleTimeoutMs }),
      ...(sql.connectTimeoutMs === undefined
        ? {}
        : { connectionTimeoutMillis: sql.connectTimeoutMs }),
      ...(sql.statementTimeoutMs === undefined
        ? {}
        : { statement_timeout: sql.statementTimeoutMs }),
      ...(sql.ssl === undefined ? {} : { ssl: sql.ssl ? (own.ssl ?? true) : false }),
    };
    const overridden = Object.keys(leyyo).filter(
      (k) => k !== 'ssl' && own[k as keyof PoolConfig] !== undefined,
    );
    if (overridden.length > 0) {
      logger.named(this).warn('Options of .pg(...) are overridden by .sql(...)', {
        database: this.name,
        options: overridden,
      });
    }
    return { ...own, ...leyyo };
  }

  /** The `code` of a pg error: a SQLSTATE of the server or a socket code of Node.js. */
  private _codeOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('code' in e)) {
      return undefined;
    }
    return typeof e.code === 'string' ? e.code : undefined;
  }
}
