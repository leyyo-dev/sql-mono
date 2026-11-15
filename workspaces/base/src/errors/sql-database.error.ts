import { BaseError, ErrorDef } from '@leyyo/core';

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'SQL database {{database}} failed ({{op}})',
  fqn: 'leyyo.sql.SqlDatabaseError',
})
export class SqlDatabaseError extends BaseError {}
