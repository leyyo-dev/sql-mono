import { DeveloperError, logger } from '@leyyo/core';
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
import pg from 'pg';
import type { Pool, PoolConfig } from 'pg';
import { SqlPostgresConfig, type SqlPostgresOptions } from './config/postgres.config.ts';

/**
 * The setup of `SqlPostgres`: `.configure(...)`, `.native(...)` with pg's pool options (`ssl`
 * details, `application_name`, ...), `.attach()`.
 */
export class SqlPostgresSetup extends SqlSetup<
  SqlPostgres,
  SqlPostgresOptions,
  SqlPostgresOptions,
  PoolConfig
> {}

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
 * A PostgreSQL database through a pg pool: `SqlPostgres.create().configure(SQL_POSTGRES_CONFIG)
 * .attach()` reads `SQL_POSTGRES_*`, `.configure({ host, database, user, password })` takes the
 * options. Parameters are positional, `$1`, `$2`, ... (an array).
 */
export class SqlPostgres extends SqlBase<Pool, SqlPostgresOptions> {
  private readonly _library: PoolConfig;

  /** The setup of a PostgreSQL database. */
  static create(name?: string): SqlPostgresSetup {
    return new SqlPostgresSetup(
      name,
      (settings, n, library) => new SqlPostgres(n, settings, library),
      SqlPostgresConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlPostgresOptions, SqlPostgresOptions>,
    library: PoolConfig | undefined,
  ) {
    super('postgres', name, settings, library);
    this._library = library ?? {};
  }

  protected async open(options: SqlPostgresOptions): Promise<Pool> {
    const pool = new pg.Pool(this._configOf(options));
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
        {
          database: this.name,
          hint: 'node-postgres binds only positional parameters ($1, $2, ...), given as an array in their order.',
          fix: "Write $1, $2, ... in the statement and pass an array: db.execute('SELECT * FROM users WHERE id = $1 AND status = $2', [id, status]).",
        },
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

  /** The pool config: `.native(...)` with the options over it. */
  private _configOf(sql: SqlPostgresOptions): PoolConfig {
    const own = this._library;
    const leyyo: PoolConfig = {
      host: sql.host,
      database: sql.database,
      user: sql.user,
      ...(sql.password === undefined ? {} : { password: sql.password }),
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
      logger.named(this).warn('Options of .native(...) are overridden by the options', {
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
