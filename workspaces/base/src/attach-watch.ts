import { testResets } from '@leyyo/core';
import type { SqlBase } from './base.ts';

/**
 * Tells the host of the connections attached after it opened the others (inside a bootstrap hook
 * that runs after it, or while the application runs), so they join the lifecycle too (record-39).
 * Internal to `@leyyo/sql`.
 */
export interface SqlAttachWatch {
  /** Sets who is told of every connection attached from now on; the host, once it took its list. */
  watch(listener: (database: SqlBase) => void): void;
  /** Ends the watch; the host at shutdown. */
  unwatch(): void;
  /** Tells the listener of an attached connection; the pool calls it. Nothing without a listener. */
  added(database: SqlBase): void;
}

class SqlAttachWatchImpl implements SqlAttachWatch {
  private _listener: ((database: SqlBase) => void) | undefined;

  watch(listener: (database: SqlBase) => void): void {
    this._listener = listener;
  }

  unwatch(): void {
    this._listener = undefined;
  }

  added(database: SqlBase): void {
    this._listener?.(database);
  }
}

/** The watch of the connections attached after `SqlHost` started. */
export const sqlAttachWatch: SqlAttachWatch = new SqlAttachWatchImpl();

// Back to the start in a test: a host of an earlier test never opens what a later one attaches.
testResets.register('leyyo.sql.attach-watch', () => {
  sqlAttachWatch.unwatch();
});
