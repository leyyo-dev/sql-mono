import { builtin, registry } from '@leyyo/core';
import type { SqlDatabase } from './database.ts';
import { sqls, type SqlDatabaseClass } from './pool.ts';

/** What `@InjectSql` was given. */
interface InjectSqlOptions {
  readonly cls?: SqlDatabaseClass<SqlDatabase>;
  readonly name?: string;
}

const injectSqlDef = builtin('leyyo.sql.InjectSql', () =>
  registry.define<InjectSqlOptions>({
    fqn: 'leyyo.sql.InjectSql',
    targets: ['accessor'],
    category: 'di',
    tags: ['sql'],
    replace: ({ cls, name }) => ({
      get: (): SqlDatabase => (cls === undefined ? sqls.get(name) : sqls.get(cls, name)),
    }),
  }),
);

/** The accessor decorator of `@InjectSql`. */
type SqlAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a SQL connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectSql('reports') accessor db!: SqlDatabase`, typed with
 * `@InjectSql(PostgresDatabase, 'reports') accessor pg!: PostgresDatabase`. Without a name it is
 * `default`; a missing connection, or one of another class, throws on access.
 */
export const InjectSql = injectSqlDef.factory(
  <D extends SqlDatabase = SqlDatabase>(
    clsOrName?: SqlDatabaseClass<D> | string,
    name?: string,
  ): SqlAccessorDecorator<D> => {
    const options: InjectSqlOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectSqlDef.decorate(options) as unknown as SqlAccessorDecorator<D>;
  },
);
