import { DeveloperError } from '@leyyo/core';

/**
 * The longest timer of Node.js, in milliseconds (about 24.8 days): a longer one, `Infinity` or
 * `NaN` fires after 1 ms, so a limit above it would cut every call short instead of waiting longer.
 */
export const SQL_MAX_TIMER_MS = 2_147_483_647;

/** Counts of a pool: how many connections it keeps at least and at most. */
const COUNTS = ['min', 'max'];

/** The times whose `0` is not "no limit": SQLite's busy timeout, where `0` fails at once. */
const NEVER_WAITS: ReadonlySet<string> = new Set(['busyTimeoutMs']);

/** The range checks of the time and size settings of a connection. */
export interface SqlLimits {
  /**
   * Checks the time and size settings of options or of a config section, on the top level and in
   * `pool`: a time is a whole number of milliseconds from 0 (no limit; for SQLite's `busyTimeoutMs`: never
   * wait) to `SQL_MAX_TIMER_MS`, a
   * size or a count of the pool a whole number from 0, and `pool.min` at most `pool.max`. Missing
   * values are not checked. The config sections pass it as their `validate`, so a wrong value
   * fails the load.
   * @returns `true`, for the `validate` of a config section.
   * @throws {DeveloperError} `leyyo.sql.invalid-options`.
   */
  check(values: object): true;
}

class SqlLimitsImpl implements SqlLimits {
  check(values: object): true {
    this._checkLevel(values as Readonly<Record<string, unknown>>, '');
    const pool = (values as { readonly pool?: unknown }).pool;
    if (typeof pool === 'object' && pool !== null) {
      const counts = pool as Readonly<Record<string, unknown>>;
      this._checkLevel(counts, 'pool.');
      for (const key of COUNTS) {
        this._checkCount(counts[key], `pool.${key}`);
      }
      const { min, max } = counts;
      if (typeof min === 'number' && typeof max === 'number' && min > max) {
        throw this._invalid('pool.min', min, 'pool.min is at most pool.max');
      }
    }
    return true;
  }

  /** Checks the times and sizes of one level of the values. */
  private _checkLevel(values: Readonly<Record<string, unknown>>, prefix: string): void {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) {
        continue;
      }
      // A time setting ends with `Ms` (`statementTimeoutMs`, `pool.acquireTimeoutMs`, ...), a size
      // setting with `Bytes`.
      if (key.endsWith('Ms')) {
        if (
          !Number.isInteger(value) ||
          (value as number) < 0 ||
          (value as number) > SQL_MAX_TIMER_MS
        ) {
          throw this._invalid(
            `${prefix}${key}`,
            value,
            `a whole number of milliseconds from 0 (${NEVER_WAITS.has(key) ? 'never wait' : 'no limit'}) to ${String(SQL_MAX_TIMER_MS)}`,
          );
        }
      } else if (key.endsWith('Bytes')) {
        this._checkCount(value, `${prefix}${key}`);
      }
    }
  }

  /** Checks a size or a count: a whole number from 0. */
  private _checkCount(value: unknown, option: string): void {
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
      throw this._invalid(option, value, 'a whole number from 0');
    }
  }

  private _invalid(option: string, value: unknown, expected: string): DeveloperError {
    return new DeveloperError(
      'leyyo.sql.invalid-options',
      `The SQL setting ${option} must be ${expected}`,
      {
        option,
        value,
        hint: `Time limits are whole milliseconds up to ${String(SQL_MAX_TIMER_MS)} (the longest timer of Node.js; a longer one, Infinity or NaN fires at once and fails every call), 0 turns a limit off (busyTimeoutMs of SQLite: 0 never waits); sizes and pool counts are whole numbers from 0.`,
        fix: `Give ${option} as ${expected} in the options or in its key of the config (e.g. SQL_POSTGRES_STATEMENT_TIMEOUT_MS=300000), or leave it out for its default.`,
      },
    );
  }
}

/** The range checks of the SQL settings: `sqlLimits.check(options)`. */
export const sqlLimits: SqlLimits = new SqlLimitsImpl();
