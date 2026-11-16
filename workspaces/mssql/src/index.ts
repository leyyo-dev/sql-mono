import './guard.ts';

export {
  SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS,
  SQL_MSSQL_CONFIG,
  SqlMssqlConfig,
  type SqlMssqlOptions,
} from './config/mssql.config.ts';
export { SqlMssql, SqlMssqlSetup } from './mssql.ts';
// The only mssql of the process; applications import it from here.
export { default as mssql } from 'mssql';
