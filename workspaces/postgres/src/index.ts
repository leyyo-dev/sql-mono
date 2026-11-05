import './guard.ts';

export { PostgresDatabase, PostgresSetup, type PostgresSetupOptions } from './postgres.ts';
// The only pg of the process; applications import it from here.
export { default as pg } from 'pg';
