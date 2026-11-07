import { Config, Field, Host, Port, Secret } from '@leyyo/core';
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
  @Field('text') @Host() host!: string;
  /** `SQL_MYSQL_PORT`. */
  @Field('integer | undefined') @Port() port: number | undefined;
  /** `SQL_MYSQL_DATABASE`. */
  @Field('text') database!: string;
  /** `SQL_MYSQL_USER`. */
  @Field('text') user!: string;
  /** `SQL_MYSQL_PASSWORD`. */
  @Field('text | undefined') @Secret() password: string | undefined;
  /** `SQL_MYSQL_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`. */
  @Field(SqlPoolConfig) pool!: SqlPoolConfig;
  /** `SQL_MYSQL_CONNECT_TIMEOUT_MS`. */
  @Field('integer | undefined') connectTimeoutMs: number | undefined;
  /** `SQL_MYSQL_STATEMENT_TIMEOUT_MS`. */
  @Field('integer | undefined') statementTimeoutMs: number | undefined;
  /** `SQL_MYSQL_SSL`. */
  @Field('boolean | undefined') ssl: boolean | undefined;
}
