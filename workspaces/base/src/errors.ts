import type { SqlUnavailableError } from './errors/sql-unavailable.error.ts';
import type { SqlAuthenticationError } from './errors/sql-authentication.error.ts';
import type { SqlTimeoutError } from './errors/sql-timeout.error.ts';
import type { SqlQuotaError } from './errors/sql-quota.error.ts';
import type { SqlDuplicateError } from './errors/sql-duplicate.error.ts';
import type { SqlIntegrityError } from './errors/sql-integrity.error.ts';
import type { SqlDeadlockError } from './errors/sql-deadlock.error.ts';
import type { SqlRaisedError } from './errors/sql-raised.error.ts';
import type { SqlQueryError } from './errors/sql-query.error.ts';
import type { SqlDatabaseError } from './errors/sql-database.error.ts';

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type SqlErrorClass =
  | typeof SqlUnavailableError
  | typeof SqlAuthenticationError
  | typeof SqlTimeoutError
  | typeof SqlQuotaError
  | typeof SqlDuplicateError
  | typeof SqlIntegrityError
  | typeof SqlDeadlockError
  | typeof SqlRaisedError
  | typeof SqlQueryError
  | typeof SqlDatabaseError;
