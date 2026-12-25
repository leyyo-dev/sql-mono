/**
 * The default timeouts of the SQL drivers, in milliseconds. They are ceilings that only stop a
 * caller from waiting forever (a server that never answers, a pool whose connections are all held,
 * a stream nobody reads); they are far above what normal work takes, so they never cut it short.
 * Each one is a field of the driver's options and config, and `0` turns it off.
 */
export const SQL_TIMEOUT_DEFAULTS: Readonly<{
  /** How long opening a connection may take (`connectTimeoutMs`). */
  connectMs: number;
  /**
   * How long a caller waits for a free connection of the pool (`pool.acquireTimeoutMs`). Longer than
   * `connectMs`: the wait covers the opening of a new connection too, and a server that does not
   * answer is then reported as down, not as a busy pool.
   */
  acquireMs: number;
  /** How long a statement may run (`statementTimeoutMs`). */
  statementMs: number;
  /**
   * How long a stream waits for its reader to take the next row before it ends and gives its
   * connection back (`streamIdleTimeoutMs`).
   */
  streamIdleMs: number;
  /**
   * How long a statement of SQLite waits for the one connection while a transaction, a stream or
   * a lease holds it (`acquireTimeoutMs` of a file database); longer than a pool's, since every
   * statement of the file waits behind the transaction that runs.
   */
  fileAcquireMs: number;
  /**
   * How long `SqlHost` waits at shutdown for one connection to close before it says so and goes
   * on: below the 10 s core gives a shutdown hook, so a connection that hangs (a pool waiting for
   * a client that is never given back) is named in the log.
   */
  closeMs: number;
}> = {
  connectMs: 10_000,
  acquireMs: 15_000,
  statementMs: 300_000,
  streamIdleMs: 60_000,
  fileAcquireMs: 60_000,
  closeMs: 8_000,
};
