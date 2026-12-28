import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database refused the user or the password, or they have no right to the database: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} refused the credentials or a right ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlAuthenticationError extends BaseError {}
