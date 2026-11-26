import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A unique constraint or a primary key failed: the row is there already (409). The `constraint`
 * param names it when the library tells it.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{database}} rejected the statement: the key is taken ({{op}})',
})
export class SqlDuplicateError extends ConflictError {}
