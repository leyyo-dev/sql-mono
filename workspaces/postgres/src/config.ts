import { Alias, Config, Field, Host, Port, Secret } from '@leyyo/core';
import { SqlPoolConfig, type SqlServerOptions } from '@leyyo/sql';

/** The FQN of `SqlPostgresConfig`, its token in `.configure(...)`. */
export const SQL_POSTGRES_CONFIG = 'leyyo.sql.postgres.SqlPostgresConfig';

/** The options of a PostgreSQL connection. */
export type SqlPostgresOptions = SqlServerOptions;

/**
 * The config of a PostgreSQL connection, `SQL_POSTGRES_*`, read only when a connection uses it
 * (`.configure(SQL_POSTGRES_CONFIG)`). pg's own variables (`PGHOST`, `PGPORT`, `PGDATABASE`,
 * `PGUSER`) are aliases; the password is not (secrets have no aliases).
 */
@Config(SQL_POSTGRES_CONFIG, { prefix: 'SQL_POSTGRES', onDemand: true })
export class SqlPostgresConfig implements SqlPostgresOptions {
  /** `SQL_POSTGRES_HOST`, or `PGHOST`. */
  @Field('text') @Host() @Alias('PGHOST') host!: string;
  /** `SQL_POSTGRES_PORT`, or `PGPORT`. */
  @Field('integer | undefined') @Port() @Alias('PGPORT') port: number | undefined;
  /** `SQL_POSTGRES_DATABASE`, or `PGDATABASE`. */
  @Field('text') @Alias('PGDATABASE') database!: string;
  /** `SQL_POSTGRES_USER`, or `PGUSER`. */
  @Field('text') @Alias('PGUSER') user!: string;
  /** `SQL_POSTGRES_PASSWORD`. */
  @Field('text | undefined') @Secret() password: string | undefined;
  /** `SQL_POSTGRES_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`. */
  @Field(SqlPoolConfig) pool!: SqlPoolConfig;
  /** `SQL_POSTGRES_CONNECT_TIMEOUT_MS`. */
  @Field('integer | undefined') connectTimeoutMs: number | undefined;
  /** `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`. */
  @Field('integer | undefined') statementTimeoutMs: number | undefined;
  /** `SQL_POSTGRES_SSL`. */
  @Field('boolean | undefined') ssl: boolean | undefined;
}
