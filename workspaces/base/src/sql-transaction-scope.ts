import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqlTransaction } from './base.ts';

/** The open transaction of a connection in the running call, and whether it is still open. */
interface Active {
  /** `undefined` in work that runs beside it (`without`). */
  readonly tx: SqlTransaction | undefined;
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
  /** Whether the running call is work beside an open transaction of `name`, which waits for it. */
  isBeside(name: string): boolean;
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

  isBeside(name: string): boolean {
    const active = this._store.getStore()?.get(name);
    return active !== undefined && active.tx === undefined && active.isOpen();
  }

  run<R>(name: string, tx: SqlTransaction, isOpen: () => boolean, fn: () => R): R {
    const next = new Map(this._store.getStore());
    next.set(name, { tx, isOpen });
    return this._store.run(next, fn);
  }

  without<R>(name: string, fn: () => R): R {
    const current = this._store.getStore();
    const active = current?.get(name);
    if (active?.tx === undefined) {
      return fn();
    }
    const next = new Map(current);
    next.set(name, { tx: undefined, isOpen: active.isOpen });
    return this._store.run(next, fn);
  }
}

/**
 * The open transactions of the running call.
 * @internal
 */
export const sqlTransactionScope: SqlTransactionScope = new SqlTransactionScopeImpl();
