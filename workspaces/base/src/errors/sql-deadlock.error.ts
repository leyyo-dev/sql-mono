import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** A deadlock or a serialization failure; retrying may help. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} stopped the statement for a deadlock ({{op}})',
})
export class SqlDeadlockError extends ConflictError {}
