import './guard.ts';

export { MysqlDatabase, MysqlSetup, type MysqlSetupOptions } from './mysql.ts';
// The only mysql2 of the process (its promise API); applications import it from here.
export { default as mysql } from 'mysql2/promise';
