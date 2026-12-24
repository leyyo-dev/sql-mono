import { builtin, registry } from '@leyyo/core';
import { knexes, type SqlKnex } from './knex.ts';

/** What `@InjectKnex` was given. */
interface InjectKnexOptions {
  readonly name?: string;
}

const injectKnexDef = builtin('leyyo.sql.InjectKnex', () =>
  registry.define<InjectKnexOptions, 'accessor'>({
    fqn: 'leyyo.sql.InjectKnex',
    targets: ['accessor'],
    category: 'di',
    tags: ['sql', 'knex'],
    replace: ({ name }) => ({
      get: (): SqlKnex => knexes.get(name),
    }),
  }),
);

/** The accessor decorator of `@InjectKnex`. */
type KnexAccessorDecorator = <This>(
  target: ClassAccessorDecoratorTarget<This, SqlKnex>,
  context: ClassAccessorDecoratorContext<This, SqlKnex>,
) => ClassAccessorDecoratorResult<This, SqlKnex>;

/**
 * Injects a knex of the pool, read on every access, so the order of setup and bootstrap does not
 * matter: `@InjectKnex('reports') accessor kx!: SqlKnex`. Without a name it is `main`; a
 * missing knex throws on access.
 */
export const InjectKnex = injectKnexDef.factory((name?: string): KnexAccessorDecorator => {
  const options: InjectKnexOptions = name === undefined ? {} : { name };
  return injectKnexDef.decorate(options) as unknown as KnexAccessorDecorator;
});
