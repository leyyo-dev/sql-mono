import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The database refused the user or the password, or they have no right to the database: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'SQL database {{database}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.sql.SqlAuthenticationError',
})
export class SqlAuthenticationError extends BaseError {}
