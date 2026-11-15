import { ConflictError, ErrorDef } from '@leyyo/core';

/** A deadlock or a serialization failure; retrying may help. */
@ErrorDef({
  message: 'SQL database {{database}} stopped the statement for a deadlock ({{op}})',
  fqn: 'leyyo.sql.SqlDeadlockError',
})
export class SqlDeadlockError extends ConflictError {}
