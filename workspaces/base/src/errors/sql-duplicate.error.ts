import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { SQL_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A unique constraint or a primary key failed: the row is there already (409). Its params name,
 * when the database tells them, the `constraint`, the `table` and the `fields` of the key (the
 * columns; declared with `.uniques(...)` of the setup for a database that names only the
 * constraint), never the values, which may be personal data. Only the service reads them: a caller
 * gets none of them (`SQL_INTERNAL_PARAMS`). A service turns it into its own error of the field
 * (`{ field: 'email' }`), which a front end shows under that field.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} rejected the statement: the key is taken ({{op}})',
  internalParams: SQL_INTERNAL_PARAMS,
})
export class SqlDuplicateError extends ConflictError {
  /** The table of the key, when the database tells it. */
  get table(): string | undefined {
    const table = this.params['table'];
    return typeof table === 'string' ? table : undefined;
  }

  /** The fields (columns) of the key; empty when neither the database nor a declaration names them. */
  get fields(): readonly string[] {
    const fields = this.params['fields'];
    return Array.isArray(fields) ? fields.filter((i): i is string => typeof i === 'string') : [];
  }
}
