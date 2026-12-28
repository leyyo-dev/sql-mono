import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/** A deadlock or a serialization failure; retrying may help. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} stopped the statement for a deadlock ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlDeadlockError extends ConflictError {}
