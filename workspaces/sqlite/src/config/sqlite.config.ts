import { Config, Field, Sealed } from '@leyyo/core';
import type { SqlFileOptions } from '@leyyo/sql';

/** The FQN of `SqlSqliteConfig`, its token in `.configure(...)`. */
export const SQL_SQLITE_CONFIG = 'leyyo.sql.sqlite.SqlSqliteConfig';

/** The options of a SQLite connection. */
export type SqlSqliteOptions = SqlFileOptions;

/**
 * The config of a SQLite connection, `SQL_SQLITE_*`, read only when a connection uses it
 * (`.configure(SQL_SQLITE_CONFIG)`). `node:sqlite` reads no environment variable of its own, so
 * there are no aliases.
 */
@Config(SQL_SQLITE_CONFIG, { prefix: 'SQL_SQLITE', onDemand: true })
export class SqlSqliteConfig implements SqlSqliteOptions {
  /** `SQL_SQLITE_FILE`: the path of the file, `:memory:` for a database in memory. */
  @Field('text') @Sealed() file!: string;
  /** `SQL_SQLITE_IS_READ_ONLY`. */
  @Field('boolean') @Sealed() isReadOnly = false;
}
