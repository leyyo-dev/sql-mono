import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';

/**
 * The database could not be reached or the connection broke; retrying later may help. The only class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'SQL database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.sql.SqlUnavailableError',
})
export class SqlUnavailableError extends ServiceUnavailableError {}
