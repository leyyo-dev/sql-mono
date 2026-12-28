import {
  Alias,
  Config,
  Field,
  Host,
  Port,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { SqlPoolConfig, type SqlServerOptions, sqlLimits } from '@leyyo/sql';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `SqlPostgresConfig`, its token in `.configure(...)`. */
export const SQL_POSTGRES_CONFIG = FQN.of('SqlPostgresConfig');

/** The options of a PostgreSQL connection. */
export interface SqlPostgresOptions extends SqlServerOptions {
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * connection goes with TLS and the certificate verified (`ssl` defaults to on there) unless it
   * has `insecure: { reason }`, which lets `ssl: false` or `rejectUnauthorized: false` through.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a PostgreSQL connection, `SQL_POSTGRES_*`, read only when a connection uses it
 * (`.configure(SQL_POSTGRES_CONFIG)`). pg's own variables (`PGHOST`, `PGPORT`, `PGDATABASE`,
 * `PGUSER`) are aliases; the password is not (secrets have no aliases).
 */
@Config(SQL_POSTGRES_CONFIG, {
  prefix: 'SQL_POSTGRES',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlPostgresConfig implements SqlPostgresOptions {
  /** `SQL_POSTGRES_HOST`, or `PGHOST`. */
  @Field('leyyo.core.PlainText')
  @Host()
  @Alias('PGHOST')
  @Sealed()
  host!: string;
  /** `SQL_POSTGRES_PORT`, or `PGPORT`. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Alias('PGPORT')
  @Sealed()
  port: number | undefined;
  /** `SQL_POSTGRES_DATABASE`, or `PGDATABASE`. */
  @Field('leyyo.core.PlainText')
  @Alias('PGDATABASE')
  @Sealed()
  database!: string;
  /** `SQL_POSTGRES_USER`, or `PGUSER`. */
  @Field('leyyo.core.PlainText')
  @Alias('PGUSER')
  @Sealed()
  user!: string;
  /** `SQL_POSTGRES_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `SQL_POSTGRES_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig)
  pool!: SqlPoolConfig;
  /** `SQL_POSTGRES_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('leyyo.core.Integer')
  connectTimeoutMs = 10000;
  /** `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('leyyo.core.Integer')
  statementTimeoutMs = 300000;
  /** `SQL_POSTGRES_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('leyyo.core.Integer')
  streamIdleTimeoutMs = 60000;
  /**
   * `SQL_POSTGRES_SSL`: TLS; when missing, on with the certificate verified off loopback and off on
   * loopback (pg's `PGSSLMODE` decides there).
   */
  @Field('boolean | undefined')
  @Sealed()
  ssl: boolean | undefined;
  /** `SQL_POSTGRES_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `SQL_POSTGRES_EAGER`: the connection opens at start; off when missing (it opens on its first
   * statement). `SQL_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
