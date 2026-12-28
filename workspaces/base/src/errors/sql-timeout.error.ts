import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * One statement did not finish in time: the statement timeout, a lock it waited for too long, a
 * busy database file, no free connection of the pool in time (`op` `acquire`), or a stream whose
 * reader stopped reading (`op` `stream`); retrying later may help (504). The connection stays up.
 * `isAmbiguous` is `true` when the statement may have been done anyway.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} did not finish the statement in time ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlTimeoutError extends GatewayTimeoutError {}
