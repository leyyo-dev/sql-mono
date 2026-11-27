/**
 * The pg library the driver uses, the only one of the process, for applications that need it:
 * `import { pg } from '@leyyo/sql-postgres/sdk'`. Kept out of the main entry, so importing the
 * driver loads no library; the driver loads it when the connection opens.
 */
export { default as pg } from 'pg';
