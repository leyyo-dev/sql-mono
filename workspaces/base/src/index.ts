import './leyyo/guard.ts';
import './literals.ts';

export {
  SQL_DEFAULT_NAME,
  SQL_ISOLATION_LEVELS,
  SqlBase,
  type SqlParams,
  type SqlBaseLeyyo,
  type SqlExecutor,
  type SqlNativeTransaction,
  type SqlResult,
  type SqlSettings,
  type SqlTransaction,
  type SqlTransactionOptions,
  type SqlUniques,
} from './base.ts';
export { SQL_CONFIG, SqlConfig } from './config/sql.config.ts';
export { SqlConnectionScopeItems, type SqlConnectionScope } from './sql-connection-scope.ts';
export { SqlIsolationItems, type SqlIsolation } from './sql-isolation.ts';
export { SqlPropagationItems, type SqlPropagation } from './sql-propagation.ts';
export { Transactional, type TransactionalOptions } from './transactional.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
export { type SqlErrorClass } from './errors.ts';
export { SqlAuthenticationError } from './errors/sql-authentication.error.ts';
export { SqlDatabaseError } from './errors/sql-database.error.ts';
export { SqlDeadlockError } from './errors/sql-deadlock.error.ts';
export { SqlDuplicateError } from './errors/sql-duplicate.error.ts';
export { SqlIntegrityError } from './errors/sql-integrity.error.ts';
export { SqlQueryError } from './errors/sql-query.error.ts';
export { SqlQuotaError } from './errors/sql-quota.error.ts';
export { SqlRaisedError } from './errors/sql-raised.error.ts';
export { SqlTimeoutError } from './errors/sql-timeout.error.ts';
export { SqlUnavailableError } from './errors/sql-unavailable.error.ts';
export type { SqlHook } from './hooks.ts';
export { SqlHost } from './host.ts';
export { InjectSql } from './inject.ts';
export {
  type SqlLayerConnections,
  sqlLayerConnections,
  SqlLayerItemBase,
  SqlLayerPool,
  type SqlLayerPoolLeyyo,
  SqlLayerSetup,
  SqlLayerTypeRegistry,
  type SqlLayerConnection,
  type SqlLayerConnectionRequest,
  type SqlLayerDriver,
  type SqlLayerErrors,
  type SqlLayerGiven,
  type SqlLayerItem,
  type SqlLayerParts,
  type SqlLayerSpec,
  type SqlLayerTypeEntry,
} from './layer.ts';
export { sqlMetrics, type SqlMetrics, type SqlQueryResult } from './metrics.ts';
export { SQL_TIMEOUT_DEFAULTS } from './timeouts.ts';
export { SQL_MAX_TIMER_MS, sqlLimits, type SqlLimits } from './limits.ts';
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
