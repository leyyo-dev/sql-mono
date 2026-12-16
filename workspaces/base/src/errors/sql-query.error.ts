import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} could not run the statement ({{op}})',
})
export class SqlQueryError extends BaseError {}
