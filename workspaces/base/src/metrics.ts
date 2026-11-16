import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** How a statement ended. */
export type SqlQueryResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the SQL connections, created through `metricFactory` of `@leyyo/core`
 * at their first use. Nothing is measured until the application plugs a metrics package into the
 * core.
 */
export interface SqlMetrics {
  /** Counts a statement by how it ended and observes how long it took. */
  executed(connection: string, result: SqlQueryResult, seconds: number): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

class SqlMetricsImpl implements SqlMetrics {
  private _queries: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  executed(connection: string, result: SqlQueryResult, seconds: number): void {
    this._queriesMetric().inc({ connection, result });
    this._durationMetric().observe({ connection }, seconds);
  }

  $testReset(): void {
    this._queries = undefined;
    this._duration = undefined;
  }

  /** The counter of the statements, created at its first use. */
  private _queriesMetric(): MetricCounter {
    this._queries ??= metricFactory.createCounter({
      name: 'sql_queries_total',
      help: 'Statements run on a SQL connection, by how they ended',
      labelNames: ['connection', 'result'],
    });
    return this._queries;
  }

  /** The histogram of the statement durations, created at its first use. */
  private _durationMetric(): MetricHistogram {
    this._duration ??= metricFactory.createHistogram({
      name: 'sql_query_duration_seconds',
      help: 'How long a statement on a SQL connection took',
      labelNames: ['connection'],
    });
    return this._duration;
  }
}

/** The metrics of the SQL connections of the process. */
export const sqlMetrics: SqlMetrics = new SqlMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.sql.metrics', () => {
  sqlMetrics.$testReset();
});
