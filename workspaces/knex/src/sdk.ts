/**
 * knex itself, for applications that need the library or its types:
 * `import { knex, type Knex } from '@leyyo/sql-knex/sdk'`. The only knex of the process:
 * applications import it from here and never install it themselves. Kept out of the main entry
 * (sql-314).
 */
export { default as knex, type Knex } from 'knex';
