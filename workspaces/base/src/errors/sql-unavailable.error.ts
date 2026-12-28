import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503). `isAmbiguous` is `true` when the statement
 * may have been done anyway (the connection broke while it ran), so a retry may write twice.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} is unavailable ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlUnavailableError extends ServiceUnavailableError {}
