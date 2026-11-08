import './guard.ts';

export { SQL_MYSQL_CONFIG, SqlMysqlConfig, type SqlMysqlOptions } from './config/mysql.config.ts';
export { SqlMysql, SqlMysqlSetup } from './mysql.ts';
// The only mysql2 of the process (its promise API); applications import it from here.
export { default as mysql } from 'mysql2/promise';
