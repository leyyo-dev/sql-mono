import {
  connections,
  type ConnectionSpec,
  Injectable,
  logger,
  type Connection,
  healthChecks,
  OnBootstrap,
  OnReady,
  OnShutdown,
  OnVerify,
  type HookCall,
} from '@leyyo/core';
import { sqlAttachWatch } from './attach-watch.ts';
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
 * optional one until its first statement. A connection attached after `connect` ran (inside a
 * bootstrap hook that runs after it, or while the application runs) joins the same way as it is
 * attached. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class SqlHost {
  /** The starts of the connections attached after `connect`, not waited for yet. */
  private _late: Promise<unknown>[] = [];
  /** Whether the start still waits for the late ones (`connectLate` at `verify` has not run). */
  private _isStarting = true;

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
    // From here on a connection joins as it is attached (record-39).
    this._late = [];
    this._isStarting = true;
    sqlAttachWatch.watch((d) => {
      this._startLate(d);
    });
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await Promise.all(specs.map((s) => connections.start(s)));
    this._registerChecks();
  }

  /**
   * Waits for the connections attached after `connect` (inside a bootstrap or a ready hook): the
   * config of each was read as it was attached, and an eager one opens then. A wrong config or an
   * eager required connection that cannot open stops the start here, as in `connect`. Runs at
   * `ready` and again at `verify`, after every ready hook; one attached later still opens on its
   * first statement (an eager one at once, its failure logged as an error).
   * @throws {ConfigLoadError} and the errors of an eager connection's open.
   */
  @OnReady()
  @OnVerify()
  async connectLate(call?: HookCall): Promise<void> {
    try {
      while (this._late.length > 0) {
        const batch = this._late;
        this._late = [];
        const failed = (await Promise.allSettled(batch)).find((r) => r.status === 'rejected');
        if (failed !== undefined) {
          throw failed.reason;
        }
      }
    } finally {
      if (call?.stage !== 'ready') {
        this._isStarting = false;
      }
    }
  }

  /**
   * Brings a connection attached after `connect` into the lifecycle: known to `connections` at
   * once, so its first statement opens it; its config read and an eager one opened in the
   * background, waited for by `connectLate` during the start and logged as an error after it.
   */
  private _startLate(database: SqlBase): void {
    const spec = this._specOf(database, false);
    connections.register(spec);
    this._registerChecks([database]);
    const starting = Promise.resolve().then(() => {
      database.$leyyo.options();
      return connections.start(this._specOf(database));
    });
    if (this._isStarting) {
      // `connectLate` reads the error; this copy keeps one nobody waits for from being unhandled.
      starting.catch(() => undefined);
      this._late.push(starting);
      return;
    }
    starting.catch((e: unknown) => {
      log.error('A SQL connection attached after the start failed', e, {
        connection: database.name,
        driver: database.tech,
      });
    });
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(database: SqlBase, isEager = database.$leyyo.isEager()): ConnectionSpec {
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
      isEager,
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
    sqlAttachWatch.unwatch();
    this._late = [];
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
  private _registerChecks(list: readonly SqlBase[] = sqls.list()): void {
    for (const connection of list) {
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
