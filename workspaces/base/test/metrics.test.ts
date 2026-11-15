import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { MetricsService } from '@leyyo/app-infra';
import {
  SqlDatabaseError,
  sqlMetrics,
  sqls,
  SqlSetup,
  type SqlFileOptions,
  type SqlNativeTransaction,
  type SqlTransactionOptions,
} from '@leyyo/sql';
import {
  FakeConfig,
  FakeDatabase,
  fakeLibraryError,
  type FakeClient,
  type FakeNative,
} from './fake.ts';

afterEach(() => {
  sqlMetrics.$testReset();
  sqls.$testReset();
  config.$testReset();
});

describe('[6.1] metrics', () => {
  test('[6.1.1] statements are counted by how they ended and timed; ping is not measured', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    sqlMetrics.attach(service);
    sqlMetrics.attach(service);
    const db = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('SELECT 1');
    await db.execute('SELECT 2');
    db.native.next = fakeLibraryError('other', 'broken');
    await assert.rejects(db.execute('SELECT 3'), SqlDatabaseError);
    await db.ping();
    const text = await service.render();
    assert.ok(text.includes('sql_queries_total{connection="main",result="ok"} 2'));
    assert.ok(text.includes('sql_queries_total{connection="main",result="error"} 1'));
    assert.ok(text.includes('sql_query_duration_seconds_count{connection="main"} 3'));
    assert.ok(!text.includes('SELECT'));
    await db.close();
  });

  test('[6.1.2] a stream is one statement, also when read in part; a batch is one, sent at once or not', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    sqlMetrics.attach(service);
    const db = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    const bulk = BatchDatabase.create('bulk').configure({ file: ':memory:' }).attach();
    await db.connect();
    await bulk.connect();
    onTestFinished(async () => {
      await db.close();
      await bulk.close();
    });
    db.native.next = { rows: [{ id: 1 }, { id: 2 }], affected: 0 };
    for await (const row of db.stream('SELECT id FROM t')) {
      testMatch.same(row, { id: 1 });
      break;
    }
    db.native.next = fakeLibraryError('other', 'broken');
    await assert.rejects(async () => {
      for await (const row of db.stream('SELECT id FROM t')) {
        assert.notEqual(row, undefined);
      }
    }, SqlDatabaseError);
    await db.batch('INSERT INTO t VALUES (?)', [[1], [2], [3]]);
    await bulk.batch('INSERT INTO t VALUES (?)', [[1], [2], [3]]);
    const text = await service.render();
    // main: the stream read in part, the batch of three sets (one at a time); bulk: the batch.
    assert.ok(text.includes('sql_queries_total{connection="main",result="ok"} 2'));
    assert.ok(text.includes('sql_queries_total{connection="main",result="error"} 1'));
    assert.ok(text.includes('sql_queries_total{connection="bulk",result="ok"} 1'));
    assert.ok(text.includes('sql_query_duration_seconds_count{connection="main"} 3'));
  });
});

/** A driver whose transactions send a batch at once, as Oracle's `executeMany`. */
class BatchDatabase extends FakeDatabase {
  static override create(
    name?: string,
  ): SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative> {
    return new SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (settings, n, library) => new BatchDatabase(n, settings, library),
      FakeConfig,
    );
  }

  protected override async begin(
    native: FakeClient,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    const tx = await super.begin(native, options);
    return { ...tx, batch: (_sql, paramSets) => Promise.resolve(paramSets.length) };
  }
}
