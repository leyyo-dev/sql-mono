import { Config, Field, Host, Port, Sealed, Secret } from '@leyyo/core';
import { SqlPoolConfig, type SqlServerOptions } from '@leyyo/sql';

/** The FQN of `SqlMysqlConfig`, its token in `.configure(...)`. */
export const SQL_MYSQL_CONFIG = 'leyyo.sql.mysql.SqlMysqlConfig';

/** The options of a MySQL connection. */
export type SqlMysqlOptions = SqlServerOptions;

/**
 * The config of a MySQL connection, `SQL_MYSQL_*`, read only when a connection uses it
 * (`.configure(SQL_MYSQL_CONFIG)`). mysql2 reads no environment variable of its own, so there are
 * no aliases.
 */
@Config(SQL_MYSQL_CONFIG, { prefix: 'SQL_MYSQL', onDemand: true })
export class SqlMysqlConfig implements SqlMysqlOptions {
  /** `SQL_MYSQL_HOST`. */
  @Field('text') @Host() @Sealed() host!: string;
  /** `SQL_MYSQL_PORT`. */
  @Field('integer | undefined') @Port() @Sealed() port: number | undefined;
  /** `SQL_MYSQL_DATABASE`. */
  @Field('text') @Sealed() database!: string;
  /** `SQL_MYSQL_USER`. */
  @Field('text') @Sealed() user!: string;
  /** `SQL_MYSQL_PASSWORD`. */
  @Field('text | undefined') @Secret() @Sealed() password: string | undefined;
  /** `SQL_MYSQL_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig) pool!: SqlPoolConfig;
  /** `SQL_MYSQL_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('integer') connectTimeoutMs = 10000;
  /** `SQL_MYSQL_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('integer') statementTimeoutMs = 300000;
  /** `SQL_MYSQL_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('integer') streamIdleTimeoutMs = 60000;
  /** `SQL_MYSQL_SSL`. */
  @Field('boolean | undefined') @Sealed() ssl: boolean | undefined;
}
