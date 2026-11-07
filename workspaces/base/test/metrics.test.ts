import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import { MetricsService } from '@leyyo/app-infra';
import { SqlDatabaseError, sqlMetrics, sqls } from '@leyyo/sql';
import { FakeDatabase, FakeLibraryError } from './fake.ts';

afterEach(() => {
  sqlMetrics.$testReset();
  sqls.$testReset();
  config.$testReset();
});

describe('[6.1] metrics', () => {
  it('[6.1.1] statements are counted by how they ended and timed; ping is not measured', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const service = new MetricsService();
    sqlMetrics.attach(service);
    sqlMetrics.attach(service);
    const db = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('SELECT 1');
    await db.execute('SELECT 2');
    db.native.next = new FakeLibraryError('other', 'broken');
    await expect(db.execute('SELECT 3')).rejects.toBeInstanceOf(SqlDatabaseError);
    await db.ping();
    const text = await service.render();
    expect(text).toContain('sql_queries_total{connection="main",result="ok"} 2');
    expect(text).toContain('sql_queries_total{connection="main",result="error"} 1');
    expect(text).toContain('sql_query_duration_seconds_count{connection="main"} 3');
    expect(text).not.toContain('SELECT');
    await db.close();
  });
});
