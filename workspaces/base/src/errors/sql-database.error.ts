import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/** Any other failure of the database or its library. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} failed ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlDatabaseError extends BaseError {}
