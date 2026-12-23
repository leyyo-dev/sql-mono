import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { SqlBase } from './base.ts';
import { sqlAttachWatch } from './attach-watch.ts';
import { sqlHooks, type SqlHook } from './hooks.ts';

/**
 * A class of SQL connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type SqlBaseClass<D extends SqlBase> = DataSourceClass<D>;

/**
 * The SQL connections of the process, by name (the pool of `@leyyo/core`): `get(name?)` and
 * `get(Class, name?)` throw `leyyo.sql.not-found` and `leyyo.sql.wrong-class`; `hook(...)` takes a
 * `SqlHook` or a transport of `sql.opened` and `sql.closed`. A read attaches the setups left
 * without `.attach()` first.
 */
export type SqlPool = DataSourcePool<SqlBase, SqlHook>;

/** The SQL connections of the process: `sqls.get('reports')`. */
export const sqls: SqlPool = dataSourcePools.create<SqlBase, SqlHook>({
  hooks: sqlHooks,
  resetKey: 'leyyo.sql.sqls',
  // One attached after the host started joins the lifecycle too (record-39).
  onAdd: (database) => {
    sqlAttachWatch.added(database);
  },
  errors: {
    notFound: (name, known) => {
      const attached = known.join(', ') || 'none';
      return new DeveloperError('leyyo.sql.not-found', 'No SQL connection of this name', {
        name,
        hint: 'The pool holds only attached connections, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name, e.g. SqlPostgres.named('${name}').configure(SQL_POSTGRES_CONFIG), or ask for an attached name (${attached}); read it after bootstrap.`,
      });
    },
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.sql.wrong-class',
        'The SQL connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'sqls.get(Class, name) checks that the connection of the name was created by that driver class.',
          fix: `Ask with the driver it was created with: sqls.get(${found.constructor.name}, '${name}'), or ask for the name of a ${expected} connection.`,
        },
      ),
    duplicateName: (database) =>
      new DeveloperError(
        'leyyo.sql.duplicate-name',
        'A SQL connection of this name is already attached',
        {
          name: database.name,
          hint: 'SQL connections are told apart by their names across every driver; a second one with the same name could not be found again.',
          fix: `Create the "${database.name}" setup once, or give the second one another name: ${database.constructor.name}.named('other-name').configure(...).`,
        },
      ),
  },
});
