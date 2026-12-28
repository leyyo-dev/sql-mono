import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A limit of the server stopped the statement: too many connections, no memory, disk or other
 * resource left for now (SQLSTATE class `53` of PostgreSQL, `1040` of MySQL). Retrying later may
 * help (429); the server is busy, not down, so the connection stays up.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} refused the statement: a limit was reached ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlQuotaError extends TooManyRequestsError {}
