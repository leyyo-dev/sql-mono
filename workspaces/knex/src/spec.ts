import { DeveloperError } from '@leyyo/core';
import type { SqlLayerSpec } from '@leyyo/sql';

/** The names and the developer errors of the knexes, each with its literal key and texts. */
export const KNEX_SPEC: SqlLayerSpec = {
  label: 'knex',
  noun: 'knex',
  className: 'SqlKnex',
  poolName: 'knexes',
  registryName: 'sqlKnexTypes',
  owner: '@leyyo/sql-knex',
  errors: {
    /**
     *
     */
    notFound: (name, known) =>
      new DeveloperError('leyyo.sql.knex.not-found', `No knex named ${name}`, {
        name,
        hint: 'The pool holds only attached knex items, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name: SqlKnex.named('${name}').configure('postgres'), or ask for an attached name (${known.join(', ') || 'none'}); read it after bootstrap: knexes.get('${name}').`,
      }),
    /**
     *
     */
    duplicateName: (name) =>
      new DeveloperError(
        'leyyo.sql.knex.duplicate-name',
        `A knex named ${name} is already attached`,
        {
          name,
          hint: 'Every knex is found by its name; a second one with the same name could not be found again.',
          fix: `Create the "${name}" setup once, or give the second one another name: SqlKnex.named('other-name').configure(...).`,
        },
      ),
    /**
     *
     */
    duplicateType: (type) =>
      new DeveloperError(
        'leyyo.sql.knex.duplicate-type',
        `A knex database type named ${type} is already registered`,
        {
          type,
          hint: 'A type name picks one driver for every knex of the process; a second registration would replace the driver silently.',
          fix: `Register "${type}" once (a package registers its own type when it is imported), or register yours under another name: sqlKnexTypes.register('my-${type}', { ... }).`,
        },
      ),
    /**
     *
     */
    unknownType: (type, known) =>
      new DeveloperError('leyyo.sql.knex.unknown-type', `No knex database type named ${type}`, {
        type,
        known,
        hint: 'A knex runs on a registered database type, which names the driver package to load at bootstrap.',
        fix: `Use one of the registered types: ${known.join(', ')}.\nA type of another package is registered by importing that package first; your own one with sqlKnexTypes.register('${type}', { ... }).`,
      }),
    /**
     *
     */
    missingOptions: (name) =>
      new DeveloperError(
        'leyyo.sql.knex.missing-options',
        `The knex setup ${name} needs .configure(...) before .attach()`,
        {
          name,
          method: 'configure',
          hint: 'A knex needs its database type, and the options or the driver config to read.',
          fix: `Configure the "${name}" setup before it is attached: .configure('postgres') reads SQL_POSTGRES_*; .configure('postgres', { host, database, user, ... }) takes the options.\nOr start with the static form: SqlKnex.named('${name}').configure('postgres').`,
        },
      ),
    /**
     *
     */
    notResolved: (name) =>
      new DeveloperError(
        'leyyo.sql.knex.not-resolved',
        `The SQL connection of the knex ${name} is known once the application starts`,
        {
          name,
          hint: 'The knex loads its driver and opens or shares its SQL connection at bootstrap, after the config is loaded.',
          fix: `Use the knex in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: knexes.get('${name}').database.`,
        },
      ),
    /**
     *
     */
    missingDriver: (name, type, packageName, reason) =>
      new DeveloperError(
        'leyyo.sql.knex.missing-driver',
        `The knex type ${type} needs ${packageName}; install it`,
        {
          name,
          type,
          packageName,
          reason,
          hint: 'The drivers are optional peer dependencies; only the driver of a type in use is installed, and it is loaded at bootstrap.',
          fix: `npm install ${packageName}\nIf it is installed, the reason param says why it did not load.`,
        },
      ),
  },
};
