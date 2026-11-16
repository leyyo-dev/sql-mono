import { Config, Field, Host, Port, Sealed, Secret } from '@leyyo/core';
import { SqlPoolConfig, type SqlServerOptions, sqlLimits } from '@leyyo/sql';

/** The FQN of `SqlMssqlConfig`, its token in `.configure(...)`. */
export const SQL_MSSQL_CONFIG = 'leyyo.sql.mssql.SqlMssqlConfig';

/**
 * How long stopping a timed-out statement on the server may take by default (`cancelTimeoutMs`):
 * 5 s for the server to acknowledge tedious's cancel (an attention).
 */
export const SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS = 5_000;

/** The options of an MSSQL connection. */
export type SqlMssqlOptions = SqlServerOptions & {
  /**
   * How long the server may take to acknowledge the cancel of a statement that ran past
   * `statementTimeoutMs` (tedious's `cancelTimeout`; also how long a rollback waits for the
   * cancelled statements of its transaction); past it the connection is closed, which ends the
   * statement on the server too. `SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS` (5 s) when missing, `0`
   * waits as long as it takes.
   */
  readonly cancelTimeoutMs?: number | undefined;
};

/**
 * The config of an MSSQL connection, `SQL_MSSQL_*`, read only when a connection uses it
 * (`.configure(SQL_MSSQL_CONFIG)`). mssql reads no environment variable of its own, so there are
 * no aliases.
 */
@Config(SQL_MSSQL_CONFIG, {
  prefix: 'SQL_MSSQL',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlMssqlConfig implements SqlMssqlOptions {
  /** `SQL_MSSQL_HOST`. */
  @Field('text') @Host() @Sealed() host!: string;
  /** `SQL_MSSQL_PORT`. */
  @Field('integer | undefined') @Port() @Sealed() port: number | undefined;
  /** `SQL_MSSQL_DATABASE`. */
  @Field('text') @Sealed() database!: string;
  /** `SQL_MSSQL_USER`. */
  @Field('text') @Sealed() user!: string;
  /** `SQL_MSSQL_PASSWORD`. */
  @Field('text | undefined') @Secret() @Sealed() password: string | undefined;
  /** `SQL_MSSQL_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig) pool!: SqlPoolConfig;
  /** `SQL_MSSQL_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('integer') connectTimeoutMs = 10000;
  /** `SQL_MSSQL_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('integer') statementTimeoutMs = 300000;
  /** `SQL_MSSQL_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('integer') streamIdleTimeoutMs = 60000;
  /** `SQL_MSSQL_CANCEL_TIMEOUT_MS`: 5 s for stopping a timed-out statement; `0` turns it off. */
  @Field('integer') cancelTimeoutMs = SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS;
  /** `SQL_MSSQL_SSL`. */
  @Field('boolean | undefined') @Sealed() ssl: boolean | undefined;
}
