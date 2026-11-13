import './guard.ts';

export {
  SQL_DEFAULT_NAME,
  SqlBase,
  type SqlParams,
  type SqlBaseLeyyo,
  type SqlExecutor,
  type SqlNativeTransaction,
  type SqlResult,
  type SqlSettings,
  type SqlTransaction,
  type SqlTransactionOptions,
} from './base.ts';
export { SqlIsolationItems, type SqlIsolation } from './sql-isolation.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
export {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlUnavailableError,
  type SqlErrorClass,
} from './errors.ts';
export type { SqlHook } from './hooks.ts';
export { SqlHost } from './host.ts';
export { InjectSql } from './inject.ts';
export { sqlMetrics, type MetricFactory, type SqlMetrics, type SqlQueryResult } from './metrics.ts';
export { sqls, type SqlBaseClass, type SqlPool } from './pool.ts';
export {
  SqlPoolConfig,
  SqlSetup,
  type SqlFactory,
  type SqlFileOptions,
  type SqlPoolOptions,
  type SqlServerOptions,
  type SqlSetupLeyyo,
} from './setup.ts';
