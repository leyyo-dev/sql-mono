import { ConflictError, ErrorDef } from '@leyyo/core';

/**
 * A unique constraint or a primary key failed: the row is there already (409). The `constraint`
 * param names it when the library tells it.
 */
@ErrorDef({
  message: 'SQL database {{database}} rejected the statement: the key is taken ({{op}})',
  fqn: 'leyyo.sql.SqlDuplicateError',
})
export class SqlDuplicateError extends ConflictError {}
