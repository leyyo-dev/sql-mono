import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, Injectable, logger, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  InjectSql,
  SqlAuthenticationError,
  SqlHost,
  sqls,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  type SqlBase,
} from '@leyyo/sql';
import { FakeDatabase, fakeLibraryError, type FakeLibraryError } from './fake.ts';
import { recordedCheck } from './recorded.ts';

afterEach(async () => {
  vi.useRealTimers();
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/**
 * A connection that opens at bootstrap: these tests check the open at start and what follows it;
 * a connection left for its first statement is covered by sql-t304 and the tests after it.
 */
const EAGER = { file: ':memory:', eager: true };
describe('health checks', () => {
  test('[sql-t83] every connection gets a non-critical check in the health checks of the core', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    const host = new SqlHost();
    await host.connect();
    testMatch.like(await recordedCheck(infra, 'sql-main'), {
      status: 'UP',
      critical: false,
    });
    await main.close();
    await host.close();
  });

  test('[sql-t84] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    const cache = FakeDatabase.create('cache').configure(EAGER).optional().attach();
    cache.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new SqlHost();
    await host.connect();
    testMatch.like(await recordedCheck(infra, 'sql-cache'), {
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await assert.rejects(cache.execute('SELECT 1'), SqlUnavailableError);
    cache.failOpen = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(connections.find('sql', 'cache')?.isUp, true);
    await cache.execute('SELECT 1');
    await host.close();
  });

  test('[sql-t85] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_START_TRIES: 1 })] });
    const main = FakeDatabase.create('main').configure(EAGER).attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    await assert.rejects(new SqlHost().connect(), SqlUnavailableError);
  });

  test('[sql-t86] the classes that inject a connection are its users', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    FakeDatabase.create('friends').configure({ file: ':memory:' }).attach();
    @Injectable()
    class FriendRepo {
      @InjectSql('friends')
      accessor db!: SqlBase;
    }
    const host = new SqlHost();
    await host.connect();
    assert.equal(new FriendRepo().db.name, 'friends');
    testMatch.like(await recordedCheck(infra, 'sql-friends'), {
      required: true,
      usedBy: ['FriendRepo'],
    });
    await host.close();
  });

  test('[sql-t87] refused credentials or a statement timeout fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeDatabase.create('cache').configure(EAGER).optional().attach();
    const host = new SqlHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [
      FakeLibraryError,
      abstract new (...args: never[]) => object,
      number | undefined,
    ][] = [
      [fakeLibraryError('auth', 'permission denied'), SqlAuthenticationError, undefined],
      [
        fakeLibraryError('timeout', 'canceling statement due to statement timeout'),
        SqlTimeoutError,
        504,
      ],
    ];
    for (const [error, cls, status] of cases) {
      cache.native.next = error;
      const failure = await testTool.rejectionOf(cache.execute('SELECT 1'));
      assert.ok(failure instanceof cls, error.message);
      assert.ok(!(failure instanceof SqlUnavailableError), error.message);
      assert.equal((failure as SqlTimeoutError).params['$status'], status, error.message);
      assert.equal(connections.find('sql', 'cache')?.isUp, true, error.message);
    }
    assert.notEqual(await cache.execute('SELECT 1'), undefined);
  });

  test('[sql-t88] after a reset, a host registers the check of a connection of the same name again', async () => {
    for (let run = 0; run < 2; run++) {
      const infra = testTool.infra();
      config.load({ sources: [testTool.source()] });
      const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
      const host = new SqlHost();
      await host.connect();
      testMatch.like(
        await recordedCheck(infra, 'sql-main'),
        { status: 'UP' },
        `run ${String(run)}`,
      );
      await main.close();
      await host.close();
      connections.$testReset();
      sqls.$testReset();
      config.$testReset();
      await testResets.$testRun();
    }
  });
});

describe('closing', () => {
  test('[sql-t89] a connection that never closes is given up after the close budget and named once; the others close', async () => {
    config.load({ sources: [testTool.source()] });
    const stuck = FakeDatabase.create('stuck').configure(EAGER).attach();
    const other = FakeDatabase.create('other').configure(EAGER).attach();
    const host = new SqlHost();
    await host.connect();
    stuck.shutGate = new Promise(() => undefined);
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close(50);
      assert.ok(Date.now() - startedAt < 1000);
      assert.equal(other.clients[0]?.isClosed, true);
      assert.equal(stuck.isConnected, false);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A SQL connection did not close in time'))
          .map((l) => l.fields),
        [{ connection: 'stuck', driver: 'fake', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
    }
  });

  test('[sql-t90] the close budget is 8 s by default; a close that fails within it is logged with its error', async () => {
    assert.equal(SQL_TIMEOUT_DEFAULTS.closeMs, 8000);
    config.load({ sources: [testTool.source()] });
    const failing = FakeDatabase.create('failing').configure(EAGER).attach();
    const host = new SqlHost();
    await host.connect();
    const refused = new Error('close refused');
    const gate = Promise.reject(refused);
    gate.catch(() => undefined);
    failing.shutGate = gate;
    const lines = logger.$testCapture();
    try {
      await host.close();
      const failed = lines.filter((l) => l.message === 'A SQL connection failed to close');
      assert.equal(failed.length, 1);
      testMatch.like(failed[0]?.fields, { connection: 'failing', driver: 'fake' });
    } finally {
      logger.$testReset();
    }
  });

  test('[sql-t279] the HookCall of the lifecycle gives the close its budget, never NaN', async () => {
    config.load({ sources: [testTool.source()] });
    const stuck = FakeDatabase.create('stuck').configure(EAGER).attach();
    FakeDatabase.create('other').configure(EAGER).attach();
    const host = new SqlHost();
    await host.connect();
    stuck.shutGate = new Promise(() => undefined);
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close({ stage: 'shutdown', signal: new AbortController().signal, timeoutMs: 50 });
      assert.ok(Date.now() - startedAt < 1000);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A SQL connection did not close in time'))
          .map((l) => l.fields),
        [{ connection: 'stuck', driver: 'fake', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
    }
  });
});
