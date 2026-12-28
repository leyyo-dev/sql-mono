import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `SqlConfig`. */
export const SQL_CONFIG = FQN.of('SqlConfig');

/**
 * The settings of every SQL connection of the process, `SQL_*`: operations force the open at start
 * without code. It wins over the same key of a connection's own config (`SQL_POSTGRES_EAGER`) and
 * over its `.configure(...)`.
 */
@Config(SQL_CONFIG, { prefix: 'SQL' })
export class SqlConfig {
  /**
   * `SQL_EAGER`: every connection opens at start; `false` leaves every one for its first
   * statement. When unset each connection's own `eager` decides (off by default: a connection
   * opens on its first statement).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
