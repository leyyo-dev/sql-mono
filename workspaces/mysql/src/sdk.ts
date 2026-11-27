/**
 * The mysql2 library the driver uses (its promise API), the only one of the process, for
 * applications that need it: `import { mysql } from '@leyyo/sql-mysql/sdk'`. Kept out of the main
 * entry, so importing the driver loads no library; the driver loads it when the connection opens.
 */
export { default as mysql } from 'mysql2/promise';
