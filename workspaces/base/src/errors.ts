import {
  BaseError,
  ConflictError,
  ErrorDef,
  GatewayTimeoutError,
  ServiceUnavailableError,
  UnprocessableContentError,
} from '@leyyo/core';

/**
 * The database could not be reached, the connection broke or the pool had no free connection in
 * time; retrying later may help. The only class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'SQL database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.sql.SqlUnavailableError',
})
export class SqlUnavailableError extends ServiceUnavailableError {}

/**
 * The database refused the user or the password, or they have no right to the database: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'SQL database {{database}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.sql.SqlAuthenticationError',
})
export class SqlAuthenticationError extends BaseError {}

/**
 * One statement did not finish in time: the statement timeout, a lock it waited for too long, a
 * busy database file; retrying later may help (504). The connection stays up.
 */
@ErrorDef({
  message: 'SQL database {{database}} did not finish the statement in time ({{op}})',
  fqn: 'leyyo.sql.SqlTimeoutError',
})
export class SqlTimeoutError extends GatewayTimeoutError {}

/**
 * A unique constraint or a primary key failed: the row is there already (409). The `constraint`
 * param names it when the library tells it.
 */
@ErrorDef({
  message: 'SQL database {{database}} rejected the statement: the key is taken ({{op}})',
  fqn: 'leyyo.sql.SqlDuplicateError',
})
export class SqlDuplicateError extends ConflictError {}

/**
 * A foreign key, check or not-null constraint failed: the data breaks a rule of the schema (422).
 * The `constraint` param names it when the library tells it.
 */
@ErrorDef({
  message: 'SQL database {{database}} rejected the statement: a constraint failed ({{op}})',
  fqn: 'leyyo.sql.SqlIntegrityError',
})
export class SqlIntegrityError extends UnprocessableContentError {}

/** A deadlock or a serialization failure; retrying may help. */
@ErrorDef({
  message: 'SQL database {{database}} stopped the statement for a deadlock ({{op}})',
  fqn: 'leyyo.sql.SqlDeadlockError',
})
export class SqlDeadlockError extends ConflictError {}

/** The database code raised an error on purpose; the message is the database's. */
@ErrorDef({
  message: 'SQL database {{database}} raised an error ({{op}})',
  fqn: 'leyyo.sql.SqlRaisedError',
})
export class SqlRaisedError extends BaseError {}

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef({
  message: 'SQL database {{database}} could not run the statement ({{op}})',
  fqn: 'leyyo.sql.SqlQueryError',
})
export class SqlQueryError extends BaseError {}

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'SQL database {{database}} failed ({{op}})',
  fqn: 'leyyo.sql.SqlDatabaseError',
})
export class SqlDatabaseError extends BaseError {}

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type SqlErrorClass =
  | typeof SqlUnavailableError
  | typeof SqlAuthenticationError
  | typeof SqlTimeoutError
  | typeof SqlDuplicateError
  | typeof SqlIntegrityError
  | typeof SqlDeadlockError
  | typeof SqlRaisedError
  | typeof SqlQueryError
  | typeof SqlDatabaseError;
