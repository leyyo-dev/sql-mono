import { DeveloperError, defineMethodInterceptor } from '@leyyo/core';
import type { SqlTransactionOptions } from './base.ts';
import { sqls } from './pool.ts';
import type { SqlPropagation } from './sql-propagation.ts';
import { sqlTransactionScope } from './sql-transaction-scope.ts';
import { FQN } from './leyyo/namespace.ts';

/** The options of `@Transactional`. */
export interface TransactionalOptions extends Omit<SqlTransactionOptions, 'signal'> {
  /** The connection (`sqls.get(name)`); `main` by default. */
  readonly database?: string;
  /** How an open transaction of the connection is treated; `required` by default. */
  readonly propagation?: SqlPropagation;
}

const transactionalDef = defineMethodInterceptor<TransactionalOptions | undefined>({
  fqn: FQN.of('Transactional'),
  around: async (call, next) => {
    const { database = 'main', propagation = 'required', ...options } = call.options ?? {};
    const where = `${call.cls.name}.${call.member}`;
    const run = async (): Promise<unknown> => {
      const result = next();
      if (!(result instanceof Promise)) {
        throw new DeveloperError(
          'leyyo.sql.transactional-not-async',
          `@Transactional needs a method that returns a promise: ${where}`,
          {
            target: where,
            hint: 'A transaction is committed when the method ends, which an async method does after its statements.',
            fix: `Make ${call.member} async.`,
          },
        );
      }
      return result;
    };
    const isOpen = sqlTransactionScope.current(database) !== undefined;
    const db = sqls.get(database);
    switch (propagation) {
      case 'required':
        return isOpen ? run() : db.transaction(run, options);
      case 'requires-new':
        return sqlTransactionScope.without(database, () => db.transaction(run, options));
      case 'supports':
        return run();
      case 'nested':
        return isOpen ? db.savepoint(run) : db.transaction(run, options);
      case 'not-supported':
        return sqlTransactionScope.without(database, run);
      case 'mandatory':
      case 'never':
        if (propagation === 'mandatory' && !isOpen) {
          throw new DeveloperError(
            'leyyo.sql.transaction-required',
            `${where} needs an open transaction of ${database}`,
            {
              target: where,
              connection: database,
              driver: db.tech,
              hint: "@Transactional({ propagation: 'mandatory' }) joins the caller’s transaction and opens none.",
              fix: `Call ${where} from a method with @Transactional, or give it propagation 'required'.`,
            },
          );
        }
        if (propagation === 'never' && isOpen) {
          throw new DeveloperError(
            'leyyo.sql.transaction-refused',
            `${where} runs without a transaction of ${database}, and one is open`,
            {
              target: where,
              connection: database,
              driver: db.tech,
              hint: "@Transactional({ propagation: 'never' }) refuses to run inside a transaction.",
              fix: `Call ${where} outside the transaction, or give it propagation 'not-supported'.`,
            },
          );
        }
        return run();
    }
  },
});

/**
 * Runs an async method of a service in a transaction of a SQL connection (Spring's
 * `@Transactional`): every `execute`, `stream` and `batch` of the connection made while it runs,
 * the repositories' included, is committed when the method ends and rolled back when it throws.
 * `propagation` decides what an open transaction does (`required` by default: join it or open
 * one); `isolation`, `isReadOnly` and `retries` are those of `transaction(...)`.
 * ```ts
 * @Transactional({ isolation: 'serializable' }) async transfer(from: string, to: string) { ... }
 * ```
 * @throws {DeveloperError} `leyyo.sql.transactional-not-async`, `leyyo.sql.transaction-required`,
 * `leyyo.sql.transaction-refused`, and those of `sqls.get` and `savepoint`.
 */
export const Transactional = transactionalDef.factory((options?: TransactionalOptions) =>
  transactionalDef.decorate(options),
);
