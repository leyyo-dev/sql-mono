import { Config, Field, Sealed } from '@leyyo/core';
import { sqlLimits, type SqlFileOptions } from '@leyyo/sql';

/** The FQN of `SqlSqliteConfig`, its token in `.configure(...)`. */
export const SQL_SQLITE_CONFIG = 'leyyo.sql.sqlite.SqlSqliteConfig';

/** The options of a SQLite connection. */
export type SqlSqliteOptions = SqlFileOptions;

/**
 * The config of a SQLite connection, `SQL_SQLITE_*`, read only when a connection uses it
 * (`.configure(SQL_SQLITE_CONFIG)`). `node:sqlite` reads no environment variable of its own, so
 * there are no aliases.
 */
@Config(SQL_SQLITE_CONFIG, {
  prefix: 'SQL_SQLITE',
  onDemand: true,
  validate: (values) => sqlLimits.check(values),
})
export class SqlSqliteConfig implements SqlSqliteOptions {
  /** `SQL_SQLITE_FILE`: the path of the file, `:memory:` for a database in memory. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  file!: string;
  /** `SQL_SQLITE_IS_READ_ONLY`. */
  @Field('boolean')
  @Sealed()
  isReadOnly = false;
  /** `SQL_SQLITE_ACQUIRE_TIMEOUT_MS`: 60 s waiting for the connection; `0` waits as long as it takes. */
  @Field('leyyo.core.Integer')
  acquireTimeoutMs = 60000;
  /** `SQL_SQLITE_STREAM_IDLE_TIMEOUT_MS`: 60 s without a read ends a stream; `0` turns it off. */
  @Field('leyyo.core.Integer')
  streamIdleTimeoutMs = 60000;
  /**
   * `SQL_SQLITE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * statement). `SQL_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
