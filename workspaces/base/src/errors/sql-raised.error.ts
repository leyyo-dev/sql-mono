import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/** The database code raised an error on purpose; the message is the database's. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} raised an error ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlRaisedError extends BaseError {}
