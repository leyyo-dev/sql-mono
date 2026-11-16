import {
  connections,
  Injectable,
  logger,
  type Connection,
  OnBootstrap,
  OnShutdown,
  packageGuard,
} from '@leyyo/core';
import { SqlUnavailableError } from './errors/sql-unavailable.error.ts';
import { sqlMetrics } from './metrics.ts';
import { healthChecks, sqls, type SqlPoolImpl } from './pool.ts';
import { SQL_TIMEOUT_DEFAULTS } from './timeouts.ts';
import type { SqlBase } from './base.ts';

// The pool with the methods the package uses itself.
const databasePool = sqls as SqlPoolImpl;

/**
 * Puts the SQL connections into the lifecycle: they open at bootstrap and close at shutdown.
 * When the application has imported `@leyyo/app-infra`, every connection gets a non-critical
 * health check, `sql-<name>`, and `sqlMetrics` measures the statements. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class SqlHost {
  /**
   * Opens every attached connection; a required one that fails stops the start, an optional one
   * (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    databasePool.verify();
    await Promise.all(
      databasePool.list().map((d) =>
        connections.open({
          area: 'sql',
          name: d.name,
          open: () => d.connect(),
          probe: () => (d.isConnected ? d.ping() : d.connect()),
          unavailable: () => new SqlUnavailableError({ database: d.name, op: 'down' }),
        }),
      ),
    );
    await this._attachInfra();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning. A connection that has not closed within `timeoutMs`
   * (`SQL_TIMEOUT_DEFAULTS.closeMs`, 8 s; `0` waits as long as it takes) is logged once as a
   * warning and goes on closing in the background; a later failure of it is logged too.
   */
  @OnShutdown()
  async close(timeoutMs: number = SQL_TIMEOUT_DEFAULTS.closeMs): Promise<void> {
    connections.stop('sql');
    const list = databasePool.list();
    const results = await Promise.allSettled(list.map((d) => this._closeWithin(d, timeoutMs)));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        logger
          .named(this)
          .warn('A SQL connection failed to close', r.reason, { database: list[index]?.name });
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
    const fields = { database: database.name };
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
      logger.named(this).warn('A SQL connection failed to close', e, fields);
    });
    try {
      await Promise.race([closed, late]);
    } finally {
      clearTimeout(timer);
    }
    if (wait.isLate) {
      logger
        .named(this)
        .warn('A SQL connection did not close in time; it goes on closing in the background', {
          ...fields,
          timeoutMs,
        });
    }
  }

  /**
   * A check per connection and the metrics of `sqlMetrics`, when the application has imported
   * `@leyyo/app-infra`; it is never loaded from here, so an application without it gets no infra endpoints.
   */
  private async _attachInfra(): Promise<void> {
    if (!packageGuard.has('@leyyo/app-infra')) {
      return;
    }
    const infra = await import('@leyyo/app-infra');
    sqlMetrics.attach(infra.metrics);
    for (const connection of databasePool.list()) {
      const name = `sql-${connection.name}`;
      if (!healthChecks.has(name)) {
        infra.health.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
        healthChecks.add(name);
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('sql', name);
    return connection === undefined ? {} : { connection };
  }
}
