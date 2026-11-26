import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * One statement did not finish in time: the statement timeout, a lock it waited for too long, a
 * busy database file, no free connection of the pool in time (`op` `acquire`), or a stream whose
 * reader stopped reading (`op` `stream`); retrying later may help (504). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{database}} did not finish the statement in time ({{op}})',
})
export class SqlTimeoutError extends GatewayTimeoutError {}
