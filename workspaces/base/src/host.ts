import {
  connections,
  type ConnectionSpec,
  Injectable,
  logger,
  type Connection,
  healthChecks,
  OnBootstrap,
  OnShutdown,
  type HookCall,
} from '@leyyo/core';
import { SqlUnavailableError } from './errors/sql-unavailable.error.ts';
import { sqls } from './pool.ts';
import { SQL_TIMEOUT_DEFAULTS } from './timeouts.ts';
import type { SqlBase } from './base.ts';

const log = logger.named('leyyo.sql.SqlHost');

// The pool with the methods the package uses itself.

/**
 * Puts the SQL connections into the lifecycle: an eager connection opens at bootstrap, any other
 * on its first statement; all close at shutdown. Every connection gets a non-critical health
 * check, `sql-<name>`, through `healthChecks` of `@leyyo/core`; it runs once the application plugs
 * a health package into the core; it opens an idle required connection, and is `UP` (idle) for an
 * optional one until its first statement. Joins the
 * application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlHost {
  /**
   * Reads the config of every attached connection (a wrong config stops the start, opened or
   * not), then opens the eager ones (`.configure({ eager: true })`, `SQL_<DRIVER>_EAGER`,
   * `SQL_EAGER`). Any other opens on its first statement, transaction, stream or batch (its driver
   * loads its library then); the migrations and seeds of `@leyyo/sql-migrate` that run at start
   * open the connections they run on there. A required connection that fails to open at start
   * stops it, an optional one (`.optional()`) is tried again in the background.
   * @throws {ConfigLoadError} when a connection's config is missing or wrong, and the errors of
   * an eager connection's open.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    sqls.$leyyo.verify();
    const list = sqls.list();
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await Promise.all(specs.map((s) => connections.start(s)));
    this._registerChecks();
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(database: SqlBase): ConnectionSpec {
    return {
      area: 'sql',
      name: database.name,
      open: (signal?: AbortSignal) => database.connect(signal),
      probe: () => connections.probe(database),
      // Another driver over this pool (a search engine, a vector store) may open it by itself.
      isOpen: () => database.isConnected,
      unavailable: () =>
        new SqlUnavailableError({ connection: database.name, driver: database.tech, op: 'down' }),
      direction: database.direction,
      isEager: database.$leyyo.isEager(),
    };
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning. A connection that has not closed within `timeoutMs`
   * (`SQL_TIMEOUT_DEFAULTS.closeMs`, 8 s; `0` waits as long as it takes) is logged once as a
   * warning and goes on closing in the background; a later failure of it is logged too.
   */
  @OnShutdown()
  async close(limit?: number | HookCall): Promise<void> {
    // The lifecycle calls a hook with its HookCall: the budget is the default, cut to the time the
    // hook has left; a direct call may give the budget itself.
    const timeoutMs =
      typeof limit === 'number'
        ? limit
        : Math.min(
            SQL_TIMEOUT_DEFAULTS.closeMs,
            limit === undefined || !(limit.timeoutMs > 0) ? Infinity : limit.timeoutMs,
          );
    connections.stop('sql');
    // A close builds nothing: a setup left without .attach() was never started.
    const list = sqls.$leyyo.attached();
    const results = await Promise.allSettled(list.map((d) => this._closeWithin(d, timeoutMs)));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('A SQL connection failed to close', r.reason, {
          connection: list[index]?.name,
          driver: list[index]?.tech,
        });
      }
    });
  }

  /**
   * Closes a connection, waiting at most `timeoutMs`; past it the close goes on in the background
   * and its failure is logged there.
   */
  private async _closeWithin(database: SqlBase, timeoutMs: number): Promise<void> {
    const closing = database.close();
    if (timeoutMs <= 0) {
      await closing;
      return;
    }
    const fields = { connection: database.name, driver: database.tech };
    // Written by the timer.
    const wait = { isLate: false };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        wait.isLate = true;
        resolve();
      }, timeoutMs);
    });
    const closed = closing.catch((e: unknown) => {
      if (!wait.isLate) {
        throw e;
      }
      log.warn('A SQL connection failed to close', e, fields);
    });
    try {
      await Promise.race([closed, late]);
    } finally {
      clearTimeout(timer);
    }
    if (wait.isLate) {
      log.warn('A SQL connection did not close in time; it goes on closing in the background', {
        ...fields,
        timeoutMs,
      });
    }
  }

  /** A non-critical check per connection, `sql-<name>`, registered once per process. */
  private _registerChecks(): void {
    for (const connection of sqls.list()) {
      const name = `sql-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('sql', name);
    return connection === undefined ? {} : { connection };
  }
}
