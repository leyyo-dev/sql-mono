import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqlTransaction } from './base.ts';

/** The open transaction of a connection in the running call, and whether it is still open. */
interface Active {
  readonly tx: SqlTransaction;
  readonly isOpen: () => boolean;
}

/**
 * The transactions open in the running call, by connection name (an async context): a statement
 * of the connection runs in its transaction, and `transaction(...)` joins it. Internal to
 * `@leyyo/sql`; `@Transactional` and `SqlBase` use it.
 * @internal
 */
export interface SqlTransactionScope {
  /** The open transaction of `name` in the running call, if any. */
  current(name: string): SqlTransaction | undefined;
  /** Runs `fn` with `tx` as the open transaction of `name`. */
  run<R>(name: string, tx: SqlTransaction, isOpen: () => boolean, fn: () => R): R;
  /** Runs `fn` with no open transaction of `name` (one that suspends the caller's). */
  without<R>(name: string, fn: () => R): R;
}

class SqlTransactionScopeImpl implements SqlTransactionScope {
  private readonly _store = new AsyncLocalStorage<ReadonlyMap<string, Active>>();

  current(name: string): SqlTransaction | undefined {
    const active = this._store.getStore()?.get(name);
    // Work that goes on after its transaction ended (a task it started) runs outside it.
    return active?.isOpen() === true ? active.tx : undefined;
  }

  run<R>(name: string, tx: SqlTransaction, isOpen: () => boolean, fn: () => R): R {
    const next = new Map(this._store.getStore());
    next.set(name, { tx, isOpen });
    return this._store.run(next, fn);
  }

  without<R>(name: string, fn: () => R): R {
    const current = this._store.getStore();
    if (current?.has(name) !== true) {
      return fn();
    }
    const next = new Map(current);
    next.delete(name);
    return this._store.run(next, fn);
  }
}

/**
 * The open transactions of the running call.
 * @internal
 */
export const sqlTransactionScope: SqlTransactionScope = new SqlTransactionScopeImpl();
