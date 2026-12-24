import { Config, Field, Sealed } from '@leyyo/core';
import { sqlLimits, type SqlFileOptions } from '@leyyo/sql';

/** The FQN of `SqlSqliteConfig`, its token in `.configure(...)`. */
export const SQL_SQLITE_CONFIG = 'leyyo.sql.sqlite.SqlSqliteConfig';

/** The options of a SQLite connection. */
export interface SqlSqliteOptions extends SqlFileOptions {
  /**
   * How long a statement waits for the lock of the file while another process (or another
   * connection) writes it, SQLite's busy timeout; then `SqlTimeoutError`. 5 s by default, `0` never
   * waits: the statement fails at once with "database is locked". `node:sqlite` is synchronous, so
   * the wait blocks the event loop of the process. `timeout` of `.native(...)` wins over it. A
   * database in memory has no such lock.
   */
  readonly busyTimeoutMs?: number | undefined;
}

/** The default of `busyTimeoutMs`: that of better-sqlite3, which is synchronous too. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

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
  /**
   * `SQL_SQLITE_BUSY_TIMEOUT_MS`: 5 s waiting for the file's lock, which blocks the event loop; `0`
   * never waits (the statement fails at once).
   */
  @Field('leyyo.core.Integer')
  busyTimeoutMs = 5000;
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
