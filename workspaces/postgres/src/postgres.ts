import { DeveloperError, logger } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlSetup,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_ISOLATION_LEVELS,
  type SqlErrorClass,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import pg from 'pg';
import type { Pool, PoolClient, PoolConfig } from 'pg';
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
  // unique_violation, exclusion_violation (a row that overlaps one already there)
  '23505': SqlDuplicateError,
  '23P01': SqlDuplicateError,
  P0001: SqlRaisedError,
  '57P01': SqlUnavailableError,
  '57P02': SqlUnavailableError,
  '57P03': SqlUnavailableError,
  '57014': SqlTimeoutError,
  '40P01': SqlDeadlockError,
  '40001': SqlDeadlockError,
};

/** SQLSTATE classes, the first two characters of the code. */
const CODE_CLASSES: Readonly<Record<string, SqlErrorClass>> = {
  '08': SqlUnavailableError,
  '53': SqlUnavailableError,
  '28': SqlAuthenticationError,
  // not_null, foreign_key, check and restrict violations
  '23': SqlIntegrityError,
  '22': SqlQueryError,
  '42': SqlQueryError,
};

/** Messages of pg for a connection that broke or could not be made. */
const CONNECTION_MESSAGES = [
  /connection terminated/i,
  /not queryable/i,
  /timeout expired/i,
  /connection timeout/i,
];

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The rows a stream fetches at a time. */
const CURSOR_ROWS = 500;

/**
 * A PostgreSQL database through a pg pool: `SqlPostgres.create().configure(SQL_POSTGRES_CONFIG)
 * .attach()` reads `SQL_POSTGRES_*`, `.configure({ host, database, user, password })` takes the
 * options. Parameters are positional, `$1`, `$2`, ... (an array).
 * A transaction runs on one client of the pool; a stream reads through a server-side cursor.
 */
export class SqlPostgres extends SqlBase<Pool, SqlPostgresOptions> {
  private _cursors = 0;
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
    return this._query<R>(native, sql, params);
  }

  protected override async begin(
    native: Pool,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const client = await native.connect();
    try {
      await client.query(`BEGIN${this._modeOf(options)}`);
    } catch (e) {
      client.release(e instanceof Error ? e : true);
      throw e;
    }
    let isReleased = false;
    const release = (e?: unknown): void => {
      if (!isReleased) {
        isReleased = true;
        client.release(e === undefined ? undefined : e instanceof Error ? e : true);
      }
    };
    return {
      run: (sql, params) => this._query(client, sql, params),
      stream: (sql, params) => this._cursor(client, sql, params),
      commit: async () => {
        const answer = await client.query('COMMIT');
        if (answer.command === 'ROLLBACK') {
          // An aborted transaction (a statement of it failed) answers COMMIT with ROLLBACK.
          throw this._rolledBack();
        }
        release();
      },
      rollback: async () => {
        try {
          await client.query('ROLLBACK');
          release();
        } catch (e) {
          // A connection whose rollback failed is not given to another caller.
          release(e);
          throw e;
        }
      },
    };
  }

  /**
   * The rows through a server-side cursor, a few at a time, on a client of its own in a read
   * transaction; breaking off closes it and gives the client back.
   * @yields {R} Each row.
   */
  protected override async *streamRows<R>(
    native: Pool,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const client = await native.connect();
    let isEnded = false;
    try {
      await client.query('BEGIN');
      yield* this._cursor<R>(client, sql, params);
      const answer = await client.query('COMMIT');
      isEnded = true;
      if (answer.command === 'ROLLBACK') {
        throw this._rolledBack();
      }
    } finally {
      if (isEnded) {
        client.release();
      } else {
        // Failed or broken off: the open transaction ends with its cursor. Only a client whose
        // rollback failed is broken; a healthy one goes back to the pool.
        let broken: Error | boolean | undefined;
        await client.query('ROLLBACK').catch((e: unknown) => {
          broken = e instanceof Error ? e : true;
        });
        client.release(broken);
      }
    }
  }

  /**
   * The error of a COMMIT that PostgreSQL answered with ROLLBACK (a statement of the transaction
   * failed and the work went on): nothing was written.
   */
  private _rolledBack(): SqlDatabaseError {
    return new SqlDatabaseError({ database: this.name, op: 'commit' });
  }

  /**
   * The rows of a statement through a cursor of the transaction the client is in.
   * @yields {R} Each row.
   */
  private async *_cursor<R>(
    client: PoolClient,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const name = `leyyo_cursor_${String(++this._cursors)}`;
    await this._query(client, `DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`, params);
    try {
      for (;;) {
        const { rows } = await client.query(`FETCH ${String(CURSOR_ROWS)} FROM ${name}`);
        yield* rows as R[];
        if (rows.length < CURSOR_ROWS) {
          return;
        }
      }
    } finally {
      await client.query(`CLOSE ${name}`).catch(() => undefined);
    }
  }

  /** The words after `BEGIN` of the options. */
  private _modeOf(options: SqlTransactionOptions): string {
    const parts = [
      ...(options.isolation === undefined
        ? []
        : [`ISOLATION LEVEL ${SQL_ISOLATION_LEVELS[options.isolation]}`]),
      ...(options.isReadOnly === undefined
        ? []
        : [options.isReadOnly ? 'READ ONLY' : 'READ WRITE']),
    ];
    return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
  }

  /** One statement on the pool or on a client of it. */
  private async _query<R>(
    target: Pool | PoolClient,
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    const native = target;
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
    const code = this.fieldOf(e, 'code');
    if (typeof code === 'string' && SQLSTATE.test(code)) {
      return CODES[code] ?? CODE_CLASSES[code.slice(0, 2)];
    }
    if (this.isNetworkCode(code)) {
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
}
