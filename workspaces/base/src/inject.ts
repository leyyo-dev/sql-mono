import { builtin, connections, registry } from '@leyyo/core';
import type { SqlBase } from './base.ts';
import { sqls, type SqlBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectSql` was given. */
interface InjectSqlOptions {
  readonly cls?: SqlBaseClass<SqlBase>;
  readonly name?: string;
}

const injectSqlDef = builtin(FQN.of('InjectSql'), () =>
  registry.define<InjectSqlOptions, 'accessor'>({
    fqn: FQN.of('InjectSql'),
    targets: ['accessor'],
    category: 'di',
    tags: ['sql'],
    replace: ({ cls, name }) => ({
      get(this: object): SqlBase {
        const database = cls === undefined ? sqls.get(name) : sqls.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('sql', database.name)?.use(this.constructor.name);
        return database;
      },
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
 * bootstrap does not matter: `@InjectSql('reports') accessor db!: SqlBase`, typed with
 * `@InjectSql(SqlPostgres, 'reports') accessor pg!: SqlPostgres`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectSql = injectSqlDef.factory(
  <D extends SqlBase = SqlBase>(
    clsOrName?: SqlBaseClass<D> | string,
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
