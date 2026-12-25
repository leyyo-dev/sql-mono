import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { SQL_MAX_TIMER_MS, sqls } from '@leyyo/sql';
import { SqlOracle } from '@leyyo/sql-oracle';

afterEach(() => {
  sqls.$testReset();
});

describe('the statement timeout', () => {
  test('[sql-t486] the longest one does not cut a statement', async () => {
    const db = SqlOracle.create('long')
      .configure({ host: 'h', database: 'd', user: 'u', password: 'p' })
      .attach() as unknown as {
      _timeoutMs: number;
      run(pool: object, sql: string): Promise<{ rows: unknown[] }>;
    };
    db._timeoutMs = SQL_MAX_TIMER_MS;
    const connection = {
      execute: () =>
        new Promise((resolve) => {
          setTimeout(resolve, 30, { rows: [{ n: 1 }] });
        }),
      close: () => Promise.resolve(),
    };
    const pool = { getConnection: () => Promise.resolve(connection) };
    assert.equal((await db.run(pool, 'SELECT 1 FROM dual')).rows.length, 1);
  });
});
