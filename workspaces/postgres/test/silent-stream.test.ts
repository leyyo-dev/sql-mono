import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

interface Tx {
  stream(sql: string): AsyncIterable<unknown>;
  rollback(): Promise<void>;
}

afterEach(() => {
  sqls.$testReset();
});

describe('a server that falls silent during a stream of a transaction', () => {
  test('[sql-t487] the client is let go at once: no CLOSE or ROLLBACK waits behind the lost statement', async () => {
    const db = SqlPostgres.create('silent')
      .configure({ host: 'localhost', database: 'd', user: 'u', password: 'p' })
      .attach() as unknown as { begin(pool: object, options: object): Promise<Tx> };
    const seen: string[] = [];
    const client = {
      query: (sql: string) => {
        seen.push(sql.split(' ')[0] ?? '');
        return sql.startsWith('FETCH')
          ? Promise.reject(new Error('Query read timeout'))
          : Promise.resolve({ rows: [], rowCount: 0, command: '' });
      },
      release: () => {
        seen.push('released');
      },
    };
    const tx = await db.begin({ connect: () => Promise.resolve(client) }, {});
    await assert.rejects(async () => {
      for await (const row of tx.stream('SELECT 1')) {
        assert.fail(String(row));
      }
    });
    await tx.rollback();
    testMatch.same(seen, ['BEGIN', 'DECLARE', 'FETCH', 'released']);
  });
});
