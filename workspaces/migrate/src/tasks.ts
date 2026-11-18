import { tasks } from '@leyyo/core';
import { sqlMigrate } from './runner.ts';

// `leyyo run sql.migrate` and `leyyo run sql.seed` (`leyyo migrate`, `leyyo seed`); a task runs
// after the bootstrap stage, with every connection open and the container ready.
tasks.define({
  name: 'sql.migrate',
  description:
    'Applies the pending migrations of the SQL connections: --<tech> [name] for one (main without a name), none for all',
  run: async (args) => {
    await sqlMigrate.migrate(args);
  },
});

tasks.define({
  name: 'sql.seed',
  description:
    'Applies the pending seeds of DEPLOY_ENV on the SQL connections: --<tech> [name] for one (main without a name), none for all',
  run: async (args) => {
    await sqlMigrate.seed(args);
  },
});
