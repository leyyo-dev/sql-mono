import './guard.ts';

export {
  SQL_ORACLE_CONFIG,
  SqlOracleConfig,
  type SqlOracleOptions,
} from './config/oracle.config.ts';
export { SqlOracle, SqlOracleSetup, type SqlOracleNative } from './oracle.ts';
// The only oracledb of the process; applications import it from here.
export { default as oracledb } from 'oracledb';
