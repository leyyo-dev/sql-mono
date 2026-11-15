import { BaseError, ErrorDef } from '@leyyo/core';

/** The database code raised an error on purpose; the message is the database's. */
@ErrorDef({
  message: 'SQL database {{database}} raised an error ({{op}})',
  fqn: 'leyyo.sql.SqlRaisedError',
})
export class SqlRaisedError extends BaseError {}
