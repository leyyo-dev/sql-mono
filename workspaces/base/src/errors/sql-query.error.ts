import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} could not run the statement ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlQueryError extends BaseError {}
