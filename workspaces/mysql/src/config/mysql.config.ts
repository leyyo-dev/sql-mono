import {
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

/** The FQN of `SqlMysqlConfig`, its token in `.configure(...)`. */
export const SQL_MYSQL_CONFIG = FQN.of('SqlMysqlConfig');

/**
 * How long stopping a timed-out statement on the server may take by default
 * (`killTimeoutMs`): 5 s for the connect of its own connection and 5 s for its kill.
 */
export const SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS = 5_000;

/** The options of a MySQL connection. */
export type SqlMysqlOptions = SqlServerOptions & {
  /**
   * How long stopping a timed-out statement on the server (`killQuery`) may take, for the connect
   * of its own connection and for its kill each; `SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS` (5 s)
   * when missing, `0` waits as long as they take.
   */
  readonly killTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * connection goes with TLS and the certificate verified (`ssl` defaults to on there) unless it
   * has `insecure: { reason }`, which lets `ssl: false` or `rejectUnauthorized: false` through.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
};

/**
 * The config of a MySQL connection, `SQL_MYSQL_*`, read only when a connection uses it
 * (`.configure(SQL_MYSQL_CONFIG)`). mysql2 reads no environment variable of its own, so there are
 * no aliases.
 */
@Config(SQL_MYSQL_CONFIG, {
  prefix: 'SQL_MYSQL',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlMysqlConfig implements SqlMysqlOptions {
  /** `SQL_MYSQL_HOST`. */
  @Field('leyyo.core.PlainText')
  @Host()
  @Sealed()
  host!: string;
  /** `SQL_MYSQL_PORT`. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Sealed()
  port: number | undefined;
  /** `SQL_MYSQL_DATABASE`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  database!: string;
  /** `SQL_MYSQL_USER`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  user!: string;
  /** `SQL_MYSQL_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `SQL_MYSQL_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig)
  pool!: SqlPoolConfig;
  /** `SQL_MYSQL_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('leyyo.core.Integer')
  connectTimeoutMs = 10000;
  /** `SQL_MYSQL_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('leyyo.core.Integer')
  statementTimeoutMs = 300000;
  /** `SQL_MYSQL_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('leyyo.core.Integer')
  streamIdleTimeoutMs = 60000;
  /** `SQL_MYSQL_KILL_TIMEOUT_MS`: 5 s for stopping a timed-out statement; `0` turns it off. */
  @Field('leyyo.core.Integer')
  killTimeoutMs = SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS;
  /**
   * `SQL_MYSQL_SSL`: TLS; when missing, on with the certificate verified off loopback and off on
   * loopback.
   */
  @Field('boolean | undefined')
  @Sealed()
  ssl: boolean | undefined;
  /** `SQL_MYSQL_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `SQL_MYSQL_EAGER`: the connection opens at start; off when missing (it opens on its first
   * statement). `SQL_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
