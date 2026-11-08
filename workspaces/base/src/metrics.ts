import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the SQL connections use it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the SQL connections use it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the SQL connections need. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/** How a statement ended. */
export type SqlQueryResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the SQL connections. Nothing is measured until the host attaches
 * them, which it does only when the application has imported `@leyyo/app-infra`.
 */
export interface SqlMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /** Counts a statement by how it ended and observes how long it took. */
  executed(connection: string, result: SqlQueryResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class SqlMetricsImpl implements SqlMetrics {
  private _queries: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._queries !== undefined) {
      return;
    }
    this._queries = factory.createCounter({
      name: 'sql_queries_total',
      help: 'Statements run on a SQL connection, by how they ended',
      labelNames: ['connection', 'result'],
    });
    this._duration = factory.createHistogram({
      name: 'sql_query_duration_seconds',
      help: 'How long a statement on a SQL connection took',
      labelNames: ['connection'],
    });
  }

  executed(connection: string, result: SqlQueryResult, seconds: number): void {
    this._queries?.inc({ connection, result });
    this._duration?.observe({ connection }, seconds);
  }

  $testReset(): void {
    this._queries = undefined;
    this._duration = undefined;
  }
}

/** The metrics of the SQL connections of the process. */
export const sqlMetrics: SqlMetrics = new SqlMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql.metrics', () => {
  sqlMetrics.$testReset();
});
