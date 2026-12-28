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

/** The FQN of `SqlOracleConfig`, its token in `.configure(...)`. */
export const SQL_ORACLE_CONFIG = FQN.of('SqlOracleConfig');

/**
 * The options of an Oracle connection: `database` is the service name. With `connectString` (an
 * Easy Connect string, a TNS alias) `host` and `database` are not needed.
 */
export type SqlOracleOptions = Omit<SqlServerOptions, 'host' | 'database'> & {
  /** The host of the server; not needed with `connectString`. */
  readonly host?: string | undefined;
  /** The service name; not needed with `connectString`. */
  readonly database?: string | undefined;
  /** An Easy Connect string or a TNS alias, instead of `host`, `port` and `database`. */
  readonly connectString?: string | undefined;
  /**
   * The folder of Oracle Instant Client (or of a full Oracle Client), for oracledb's thick mode,
   * which older servers and some features need. The mode belongs to the process: once one
   * connection loads the client, every Oracle connection runs in thick mode, and they all name
   * the same folder.
   */
  readonly libDir?: string | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * connection goes over TCPS with the server's certificate and name verified (`ssl` defaults to
   * on there) unless it has `insecure: { reason }`, which lets `ssl: false`, a `tcp` connect
   * string or `sslServerDNMatch: false` through. The reason is required in `staging` and
   * `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
};

/**
 * The config of an Oracle connection, `SQL_ORACLE_*`, read only when a connection uses it
 * (`.configure(SQL_ORACLE_CONFIG)`). oracledb reads no environment variable for these fields, so
 * there are no aliases.
 */
@Config(SQL_ORACLE_CONFIG, {
  prefix: 'SQL_ORACLE',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlOracleConfig implements SqlOracleOptions {
  /** `SQL_ORACLE_HOST`. */
  @Field('leyyo.core.PlainText | undefined')
  @Host()
  @Sealed()
  host: string | undefined;
  /** `SQL_ORACLE_PORT`. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Sealed()
  port: number | undefined;
  /** `SQL_ORACLE_DATABASE`: the service name. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  database: string | undefined;
  /** `SQL_ORACLE_CONNECT_STRING`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  connectString: string | undefined;
  /** `SQL_ORACLE_USER`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  user!: string;
  /** `SQL_ORACLE_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `SQL_ORACLE_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig)
  pool!: SqlPoolConfig;
  /** `SQL_ORACLE_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('leyyo.core.Integer')
  connectTimeoutMs = 10000;
  /** `SQL_ORACLE_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('leyyo.core.Integer')
  statementTimeoutMs = 300000;
  /** `SQL_ORACLE_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('leyyo.core.Integer')
  streamIdleTimeoutMs = 60000;
  /**
   * `SQL_ORACLE_SSL`: TCPS; when missing, on off loopback and off on loopback. Not used with
   * `connectString`, whose protocol decides.
   */
  @Field('boolean | undefined')
  @Sealed()
  ssl: boolean | undefined;
  /** `SQL_ORACLE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /** `SQL_ORACLE_LIB_DIR`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  libDir: string | undefined;
  /**
   * `SQL_ORACLE_EAGER`: the connection opens at start; when missing, off in thin mode (it opens
   * on its first statement) and on in thick mode (`libDir`). `SQL_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
