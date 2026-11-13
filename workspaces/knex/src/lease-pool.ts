/** One connection lent to a knex: the library's connection and how to give it back. */
export interface SqlKnexLease {
  /** The connection of the library (a tedious connection of mssql, the `node:sqlite` database). */
  readonly connection: object;
  /** Gives the connection back to its SQL connection. */
  readonly release: () => void;
}

/**
 * The pool knex takes (`connectionPool`, in tarn's shape) for a SQL connection whose `native` is
 * not a pool knex can take: every acquire leases one connection of it, and knex gives it back
 * after the query or at the end of its transaction. The connection owns its connections, so
 * `destroy` closes nothing.
 */
export class SqlKnexLeasePool {
  private readonly _lease: () => Promise<SqlKnexLease>;
  private readonly _leases = new Map<object, () => void>();
  private _pending = 0;

  /** Takes how a connection is leased. */
  constructor(lease: () => Promise<SqlKnexLease>) {
    this._lease = lease;
  }

  /** Leases a connection; knex awaits `promise`. */
  acquire(): { promise: Promise<object> } {
    this._pending += 1;
    const promise = this._lease()
      .then((i) => {
        this._leases.set(i.connection, i.release);
        return i.connection;
      })
      .finally(() => {
        this._pending -= 1;
      });
    return { promise };
  }

  /** Gives a leased connection back; `false` for one this pool did not lease. */
  release(connection: object): boolean {
    const release = this._leases.get(connection);
    if (release === undefined) {
      return false;
    }
    this._leases.delete(connection);
    release();
    return true;
  }

  /** Closes nothing: the SQL connection closes its connections with its own lifecycle. */
  destroy(): Promise<void> {
    return Promise.resolve();
  }

  /** None is idle here: a connection is leased when it is asked for. */
  numFree(): number {
    return 0;
  }

  /** The connections leased now. */
  numUsed(): number {
    return this._leases.size;
  }

  /** The leases asked for and not given yet. */
  numPendingAcquires(): number {
    return this._pending;
  }
}
