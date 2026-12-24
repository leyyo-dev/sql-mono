import { builtin, registry } from '@leyyo/core';
import { kyselies, type SqlKysely } from './kysely.ts';

/** What `@InjectKysely` was given. */
interface InjectKyselyOptions {
  readonly name?: string;
}

const injectKyselyDef = builtin('leyyo.sql.InjectKysely', () =>
  registry.define<InjectKyselyOptions, 'accessor'>({
    fqn: 'leyyo.sql.InjectKysely',
    targets: ['accessor'],
    category: 'di',
    tags: ['sql', 'kysely'],
    replace: ({ name }) => ({
      get: (): SqlKysely => kyselies.get(name),
    }),
  }),
);

/** The accessor decorator of `@InjectKysely`, typed by the accessor's database. */
type KyselyAccessorDecorator = <This, V extends object>(
  target: ClassAccessorDecoratorTarget<This, V>,
  context: ClassAccessorDecoratorContext<This, V>,
) => ClassAccessorDecoratorResult<This, V>;

/**
 * Injects a Kysely instance of the pool, read on every access, so the order of setup and bootstrap does not
 * matter: `@InjectKysely('reports') accessor kx!: SqlKysely<Database>`. Without a name it is `main`; a
 * missing knex throws on access.
 */
export const InjectKysely = injectKyselyDef.factory((name?: string): KyselyAccessorDecorator => {
  const options: InjectKyselyOptions = name === undefined ? {} : { name };
  return injectKyselyDef.decorate(options) as unknown as KyselyAccessorDecorator;
});
