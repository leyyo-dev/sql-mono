import type { DatabaseSync } from 'node:sqlite';

/** The connection whose write transaction is open on a file. */
interface SqliteWriter {
  readonly native: DatabaseSync;
  /** The name of the leyyo connection. */
  readonly name: string;
}

/**
 * The open write transactions of this process, by file. SQLite lets one connection write a file, so
 * a file has one at most. `node:sqlite` waits for a lock on the thread: a wait for a transaction of
 * the same process can never end well, since that transaction needs the thread to go on.
 * @internal
 */
interface SqliteWriters {
  /** Records that `native` took the write lock of `file`. */
  start(file: string, native: DatabaseSync, name: string): void;
  /** Forgets it, when its transaction ended or its connection closed. */
  end(file: string, native: DatabaseSync): void;
  /** The name of another connection than `native` that writes `file` now. */
  otherOf(file: string, native: DatabaseSync): string | undefined;
}

class SqliteWritersImpl implements SqliteWriters {
  private readonly _writers = new Map<string, SqliteWriter>();

  start(file: string, native: DatabaseSync, name: string): void {
    this._writers.set(file, { native, name });
  }

  end(file: string, native: DatabaseSync): void {
    if (this._writers.get(file)?.native === native) {
      this._writers.delete(file);
    }
  }

  otherOf(file: string, native: DatabaseSync): string | undefined {
    const writer = this._writers.get(file);
    return writer === undefined || writer.native === native ? undefined : writer.name;
  }
}

/** The open write transactions of this process, by file. */
export const sqliteWriters: SqliteWriters = new SqliteWritersImpl();
