/**
 * The oracledb library the driver uses, the only one of the process, for applications that need
 * it: `import { oracledb } from '@leyyo/sql-oracle/sdk'`. Kept out of the main entry, so importing
 * the driver loads no library; the driver loads it when the connection opens.
 */
export { default as oracledb } from 'oracledb';
