import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** The database code raised an error on purpose; the message is the database's. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} raised an error ({{op}})',
})
export class SqlRaisedError extends BaseError {}
