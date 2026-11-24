import { DeveloperError } from '@leyyo/core';
import type { SqlLayerSpec } from '@leyyo/sql';

/** The names and the developer errors of the Kysely instances, each with its literal key and texts. */
export const KYSELY_SPEC: SqlLayerSpec = {
  label: 'kysely',
  noun: 'Kysely instance',
  className: 'SqlKysely',
  poolName: 'kyselies',
  registryName: 'sqlKyselyTypes',
  owner: '@leyyo/sql-kysely',
  errors: {
    /**
     *
     */
    notFound: (name, known) =>
      new DeveloperError('leyyo.sql.kysely.not-found', `No Kysely instance named ${name}`, {
        name,
        hint: 'The pool holds only attached Kysely instance items, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name: SqlKysely.named('${name}').configure('postgres'), or ask for an attached name (${known.join(', ') || 'none'}); read it after bootstrap: kyselies.get('${name}').`,
      }),
    /**
     *
     */
    duplicateName: (name) =>
      new DeveloperError(
        'leyyo.sql.kysely.duplicate-name',
        `A Kysely instance named ${name} is already attached`,
        {
          name,
          hint: 'Every Kysely instance is found by its name; a second one with the same name could not be found again.',
          fix: `Create the "${name}" setup once, or give the second one another name: SqlKysely.named('other-name').configure(...).`,
        },
      ),
    /**
     *
     */
    duplicateType: (type) =>
      new DeveloperError(
        'leyyo.sql.kysely.duplicate-type',
        `A Kysely instance database type named ${type} is already registered`,
        {
          type,
          hint: 'A type name picks one driver for every Kysely instance of the process; a second registration would replace the driver silently.',
          fix: `Register "${type}" once (a package registers its own type when it is imported), or register yours under another name: sqlKyselyTypes.register('my-${type}', { ... }).`,
        },
      ),
    /**
     *
     */
    unknownType: (type, known) =>
      new DeveloperError(
        'leyyo.sql.kysely.unknown-type',
        `No Kysely instance database type named ${type}`,
        {
          type,
          known,
          hint: 'A Kysely instance runs on a registered database type, which names the driver package to load at bootstrap.',
          fix: `Use one of the registered types: ${known.join(', ')}.\nA type of another package is registered by importing that package first; your own one with sqlKyselyTypes.register('${type}', { ... }).`,
        },
      ),
    /**
     *
     */
    missingOptions: (name) =>
      new DeveloperError(
        'leyyo.sql.kysely.missing-options',
        `The Kysely instance setup ${name} needs .configure(...) before .attach()`,
        {
          name,
          method: 'configure',
          hint: 'A Kysely instance needs its database type, and the options or the driver config to read.',
          fix: `Configure the "${name}" setup before it is attached: .configure('postgres') reads SQL_POSTGRES_*; .configure('postgres', { host, database, user, ... }) takes the options.\nOr start with the static form: SqlKysely.named('${name}').configure('postgres').`,
        },
      ),
    /**
     *
     */
    notResolved: (name) =>
      new DeveloperError(
        'leyyo.sql.kysely.not-resolved',
        `The SQL connection of the Kysely instance ${name} is known once the application starts`,
        {
          name,
          hint: 'The Kysely instance loads its driver and opens or shares its SQL connection at bootstrap, after the config is loaded.',
          fix: `Use the Kysely instance in code that runs after bootstrap (a request handler, a job), not at import or in a constructor: kyselies.get('${name}').database.`,
        },
      ),
    /**
     *
     */
    missingDriver: (name, type, packageName, reason) =>
      new DeveloperError(
        'leyyo.sql.kysely.missing-driver',
        `The Kysely instance type ${type} needs ${packageName}; install it`,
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
