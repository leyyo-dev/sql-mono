import { BaseError, ErrorDef } from '@leyyo/core';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef({
  message: 'SQL database {{database}} could not run the statement ({{op}})',
  fqn: 'leyyo.sql.SqlQueryError',
})
export class SqlQueryError extends BaseError {}
