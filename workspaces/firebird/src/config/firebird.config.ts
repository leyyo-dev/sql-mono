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

/** The FQN of `SqlFirebirdConfig`, its token in `.configure(...)`. */
export const SQL_FIREBIRD_CONFIG = FQN.of('SqlFirebirdConfig');

/** The options of a Firebird connection. */
export interface SqlFirebirdOptions extends SqlServerOptions {
  /**
   * Firebird's wire encryption (`WireCrypt`), not TLS: `true` requires it, `false` turns it off;
   * when missing it is required off loopback and taken when the server offers it on loopback.
   * Firebird has no TLS and its encryption is keyed by the login (SRP), never by a certificate, so
   * the transport policy of `@leyyo/core` counts it as unverified: off loopback the connection
   * needs an exception, `insecure: { reason }` (or a trusted network).
   */
  readonly ssl?: boolean | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660), with its reason; the
   * reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a Firebird connection, `SQL_FIREBIRD_*`, read only when a connection uses it
 * (`.configure(SQL_FIREBIRD_CONFIG)`). node-firebird's own variables (`FIREBIRD_HOST`,
 * `FIREBIRD_PORT`, `FIREBIRD_DATABASE`, `ISC_USER`) are aliases; the password is not (secrets have
 * no aliases).
 */
@Config(SQL_FIREBIRD_CONFIG, {
  prefix: 'SQL_FIREBIRD',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlFirebirdConfig implements SqlFirebirdOptions {
  /** `SQL_FIREBIRD_HOST`, or `FIREBIRD_HOST`. */
  @Field('leyyo.core.PlainText')
  @Host()
  @Alias('FIREBIRD_HOST')
  @Sealed()
  host!: string;
  /** `SQL_FIREBIRD_PORT`, or `FIREBIRD_PORT`; 3050 when missing. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Alias('FIREBIRD_PORT')
  @Sealed()
  port: number | undefined;
  /**
   * `SQL_FIREBIRD_DATABASE`, or `FIREBIRD_DATABASE`: the path of the database file on the server,
   * or its alias (`databases.conf`).
   */
  @Field('leyyo.core.PlainText')
  @Alias('FIREBIRD_DATABASE')
  @Sealed()
  database!: string;
  /** `SQL_FIREBIRD_USER`, or `ISC_USER`. */
  @Field('leyyo.core.PlainText')
  @Alias('ISC_USER')
  @Sealed()
  user!: string;
  /** `SQL_FIREBIRD_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `SQL_FIREBIRD_POOL_MIN`, `_POOL_MAX`, `_POOL_IDLE_TIMEOUT_MS`, `_POOL_ACQUIRE_TIMEOUT_MS` (10 s). */
  @Field(SqlPoolConfig)
  pool!: SqlPoolConfig;
  /** `SQL_FIREBIRD_CONNECT_TIMEOUT_MS`: 10 s, `0` turns it off. */
  @Field('leyyo.core.Integer')
  connectTimeoutMs = 10000;
  /** `SQL_FIREBIRD_STATEMENT_TIMEOUT_MS`: 5 min, a ceiling; `0` turns it off. */
  @Field('leyyo.core.Integer')
  statementTimeoutMs = 300000;
  /** `SQL_FIREBIRD_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('leyyo.core.Integer')
  streamIdleTimeoutMs = 60000;
  /**
   * `SQL_FIREBIRD_SSL`: Firebird's wire encryption, required with `true`, off with `false`; when
   * missing, required off loopback and taken when offered on loopback.
   */
  @Field('boolean | undefined')
  @Sealed()
  ssl: boolean | undefined;
  /** `SQL_FIREBIRD_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `SQL_FIREBIRD_EAGER`: the connection opens at start; off when missing (it opens on its first
   * statement). `SQL_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
