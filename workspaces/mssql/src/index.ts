import './guard.ts';

export { MssqlDatabase, MssqlSetup, type MssqlSetupOptions } from './mssql.ts';
// The only mssql of the process; applications import it from here.
export { default as mssql } from 'mssql';
