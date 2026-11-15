import { Config, Field, Host, Port, Sealed, Secret } from '@leyyo/core';
import { SqlPoolConfig, type SqlServerOptions } from '@leyyo/sql';

/** The FQN of `SqlMssqlConfig`, its token in `.configure(...)`. */
export const SQL_MSSQL_CONFIG = 'leyyo.sql.mssql.SqlMssqlConfig';

/** The options of an MSSQL connection. */
export type SqlMssqlOptions = SqlServerOptions;

/**
 * The config of an MSSQL connection, `SQL_MSSQL_*`, read only when a connection uses it
 * (`.configure(SQL_MSSQL_CONFIG)`). mssql reads no environment variable of its own, so there are
 * no aliases.
 */
@Config(SQL_MSSQL_CONFIG, { prefix: 'SQL_MSSQL', onDemand: true })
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
  /** `SQL_MSSQL_SSL`. */
  @Field('boolean | undefined') @Sealed() ssl: boolean | undefined;
}
