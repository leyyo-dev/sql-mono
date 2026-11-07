import './guard.ts';

export { SQL_POSTGRES_CONFIG, SqlPostgresConfig, type SqlPostgresOptions } from './config.ts';
export { SqlPostgres, SqlPostgresSetup } from './postgres.ts';
// The only pg of the process; applications import it from here.
export { default as pg } from 'pg';
