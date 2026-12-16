import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** Any other failure of the database or its library. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} failed ({{op}})',
})
export class SqlDatabaseError extends BaseError {}
