import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A foreign key, check or not-null constraint failed: the data breaks a rule of the schema (422).
 * The `constraint` param names it when the library tells it.
 */
@ErrorDef(FQN, {
  message: 'SQL database {{connection}} rejected the statement: a constraint failed ({{op}})',
})
export class SqlIntegrityError extends UnprocessableContentError {}
