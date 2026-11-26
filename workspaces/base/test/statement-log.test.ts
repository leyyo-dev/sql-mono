import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, logger, testResets, type LogRecord } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlDatabaseError, sqlMetrics, sqls } from '@leyyo/sql';
import { FakeDatabase, fakeLibraryError } from './fake.ts';
import { recordedTotal } from './recorded.ts';

const STATEMENTS = 'leyyo.sql.SqlStatements';

afterEach(async () => {
  logger.$testReset();
  sqlMetrics.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** Captures the lines; `debug` on for the statement logger only when `isOn`. */
function capture(isOn: boolean): LogRecord[] {
  const lines = logger.$testCapture();
  logger.useRules({
    levelOf: (name) => (isOn && name === STATEMENTS ? 'debug' : undefined),
    piiKeys: () => [],
  });
  return lines;
}

/** The statement lines among the captured ones. */
function statementsOf(lines: readonly LogRecord[]): LogRecord[] {
  return lines.filter((l) => l.logger === STATEMENTS);
}

/** An open fake connection `main`, closed when the test ends. */
async function openMain(): Promise<FakeDatabase> {
  config.load({ sources: [testTool.source()] });
  const db = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
  await db.connect();
  onTestFinished(() => db.close());
  return db;
}

describe('statement log', () => {
  test('[sql-t292] no statement line while debug is off for its logger; the metrics count anyway', async () => {
    const infra = testTool.infra();
    const lines = capture(false);
    const db = await openMain();
    await db.execute('SELECT 1');
    assert.equal(statementsOf(lines).length, 0);
    assert.equal(
      recordedTotal(infra, 'sql_queries_total', { connection: 'main', result: 'ok' }),
      1,
    );
  });

  test('[sql-t293] an execute writes its text, its masked parameters, its counts and its duration at debug', async () => {
    const lines = capture(true);
    const db = await openMain();
    db.native.next = { rows: [{ id: 1 }, { id: 2 }], affected: 0 };
    await db.execute('SELECT id FROM users WHERE email = @email AND password = @password', {
      email: 'ali@example.com',
      password: 'p4ss',
    });
    await db.execute('SELECT id FROM users WHERE email = $1', ['veli@example.com']);
    const found = statementsOf(lines);
    const named = found[0];
    const positional = found[1];
    assert.ok(named !== undefined && positional !== undefined);
    assert.equal(named.level, 'debug');
    assert.equal(named.message, 'sql statement');
    assert.equal(typeof named.durationMs, 'number');
    testMatch.same(named.fields, {
      database: 'main',
      tech: 'fake',
      op: 'execute',
      isInTransaction: false,
      sql: 'SELECT id FROM users WHERE email = @email AND password = @password',
      params: { email: 'a***@example.com', password: '[Redacted]' },
      result: 'ok',
      rows: 2,
      affected: 0,
    });
    const params = positional.fields?.['params'];
    assert.ok(Array.isArray(params));
    assert.notEqual(params[0], 'veli@example.com');
    assert.ok(!JSON.stringify(lines).includes('p4ss'));
  });

  test('[sql-t294] a failed statement names its error class, never its message', async () => {
    const lines = capture(true);
    const db = await openMain();
    db.native.next = fakeLibraryError('other', 'value 42 is broken');
    await assert.rejects(db.execute('SELECT 3'), SqlDatabaseError);
    testMatch.like(statementsOf(lines)[0]?.fields, {
      op: 'execute',
      sql: 'SELECT 3',
      result: 'error',
      error: 'SqlDatabaseError',
    });
    assert.ok(!JSON.stringify(statementsOf(lines)).includes('value 42'));
  });

  test('[sql-t295] a transaction marks its statements; a stream counts the rows read, a batch its sets', async () => {
    const lines = capture(true);
    const db = await openMain();
    await db.transaction(async (tx) => {
      await tx.execute('UPDATE t SET a = ?', [1]);
    });
    db.streamed = [{ id: 1 }, { id: 2 }, { id: 3 }];
    for await (const row of db.stream('SELECT id FROM t')) {
      assert.notEqual(row, undefined);
      break;
    }
    await db.batch('INSERT INTO t VALUES (?)', [[1], [2], [3]]);
    const fields = statementsOf(lines).map((l) => l.fields);
    // The COMMIT of the fake runs on the client, not through the transaction's execute.
    testMatch.same(fields, [
      {
        database: 'main',
        tech: 'fake',
        op: 'execute',
        isInTransaction: true,
        sql: 'UPDATE t SET a = ?',
        params: [1],
        result: 'ok',
        rows: 0,
        affected: 0,
      },
      {
        database: 'main',
        tech: 'fake',
        op: 'stream',
        isInTransaction: false,
        sql: 'SELECT id FROM t',
        result: 'ok',
        rows: 1,
      },
      {
        database: 'main',
        tech: 'fake',
        op: 'batch',
        isInTransaction: true,
        sql: 'INSERT INTO t VALUES (?)',
        sets: 3,
        result: 'ok',
        affected: 0,
      },
    ]);
  });
});
