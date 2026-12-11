import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { ConfigLoadError, config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlHost,
  sqls,
  SqlSetup,
  SqlUnavailableError,
  type SqlFileOptions,
  type SqlSettings,
} from '@leyyo/sql';
import { FAKE_CONFIG, FakeDatabase, fakeLibraryError, type FakeNative } from './fake.ts';
import { recordedCheck } from './recorded.ts';

afterEach(async () => {
  vi.useRealTimers();
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const FILE = { file: ':memory:' };

/** A fake driver that opens at start by default, as a memory driver does. */
class EagerByDefault extends FakeDatabase {
  static override defaultEager = true;

  static createEager(
    name?: string,
  ): SqlSetup<EagerByDefault, SqlFileOptions, SqlFileOptions, FakeNative> {
    return new SqlSetup<EagerByDefault, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (s, n, l) => new EagerByDefault(n, s, l),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlFileOptions, SqlFileOptions>,
    library: FakeNative | undefined,
  ) {
    super(name, settings, library);
  }
}

describe('connections opened on their first use', () => {
  test('[sql-t304] a connection that is not eager stays closed at start, healthy, and opens on its first statement, once for concurrent ones', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    // Optional: the health check opens an idle required connection (common-1756), not this one.
    const main = FakeDatabase.create('main').configure(FILE).optional().attach();
    const host = new SqlHost();
    await host.connect();
    try {
      assert.equal(main.isConnected, false);
      assert.equal(connections.find('sql', 'main')?.isIdle, true);
      // Idle: the check is UP without a ping.
      testMatch.like(await recordedCheck(infra, 'sql-main'), { status: 'UP' });
      assert.equal(
        testTool.codeOf(() => main.native),
        'leyyo.sql.not-open',
      );
      let release = (): void => undefined;
      main.openGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const open = vi.spyOn(main, 'connect');
      const statements = [1, 2, 3].map((i) => main.execute('SELECT ?', [i]));
      release();
      await Promise.all(statements);
      assert.equal(main.isConnected, true);
      // One open: `connect` is called by the first use only.
      assert.equal(open.mock.calls.length, 1);
      assert.equal(main.clients.length, 1);
      assert.equal(main.native.calls.length, 3);
      assert.equal(connections.find('sql', 'main')?.isIdle, false);
      testMatch.like(await recordedCheck(infra, 'sql-main'), { status: 'UP' });
    } finally {
      await host.close();
    }
    // A transaction and a stream open a connection left for its first use too.
    sqls.$testReset();
    connections.$testReset();
    const viaTx = FakeDatabase.create('via-tx').configure(FILE).attach();
    const viaStream = FakeDatabase.create('via-stream').configure(FILE).attach();
    const again = new SqlHost();
    await again.connect();
    await viaTx.transaction((tx) => tx.execute('SELECT 1'));
    for await (const row of viaStream.stream('SELECT 1')) {
      assert.equal(row, undefined);
    }
    testMatch.same([viaTx.isConnected, viaStream.isConnected], [true, true]);
    await again.close();
    // After the shutdown nothing opens it again.
    await assert.rejects(viaTx.execute('SELECT 1'), SqlUnavailableError);
  });

  test('[sql-t305] eager and SQL_EAGER open at start, the area key winning; a driver default opens unless eager is false; every config is read at start', async () => {
    config.load({ sources: [testTool.source()] });
    const own = FakeDatabase.create('own')
      .configure({ ...FILE, eager: true })
      .attach();
    const lazy = FakeDatabase.create('lazy').configure(FILE).attach();
    const byDefault = EagerByDefault.createEager('by-default').configure(FILE).attach();
    const turnedOff = EagerByDefault.createEager('turned-off')
      .configure({ ...FILE, eager: false })
      .attach();
    const host = new SqlHost();
    await host.connect();
    testMatch.same(
      [own.isConnected, lazy.isConnected, byDefault.isConnected, turnedOff.isConnected],
      [true, false, true, false],
    );
    await host.close();
    sqls.$testReset();
    connections.$testReset();
    config.$testReset();
    // The area key wins over the connection's own `eager`, both ways.
    config.load({ sources: [testTool.source({ SQL_EAGER: 'false' }, 'env')] });
    const off = FakeDatabase.create('off')
      .configure({ ...FILE, eager: true })
      .attach();
    const offHost = new SqlHost();
    await offHost.connect();
    assert.equal(off.isConnected, false);
    await offHost.close();
    sqls.$testReset();
    connections.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ SQL_EAGER: 'true' }, 'env')] });
    const on = FakeDatabase.create('on')
      .configure({ ...FILE, eager: false })
      .attach();
    const onHost = new SqlHost();
    await onHost.connect();
    assert.equal(on.isConnected, true);
    await onHost.close();
    sqls.$testReset();
    connections.$testReset();
    config.$testReset();
    // A connection left for its first use still has its config read at start: a missing key stops
    // the start, though nothing opens.
    FakeDatabase.create('missing').configure(FAKE_CONFIG).attach();
    config.load({ sources: [testTool.source({}, 'env')] });
    await assert.rejects(new SqlHost().connect(), ConfigLoadError);
  });

  test('[sql-t306] the first statement of a connection that cannot open fails with its error; an optional one is marked down, a required one tries again on the next', async () => {
    vi.useFakeTimers();
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure(FILE).attach();
    const cache = FakeDatabase.create('cache').configure(FILE).optional().attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    cache.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new SqlHost();
    // Neither opens at start, so the start goes on.
    await host.connect();
    await assert.rejects(main.execute('SELECT 1'), SqlUnavailableError);
    await assert.rejects(cache.execute('SELECT 1'), SqlUnavailableError);
    assert.equal(connections.find('sql', 'cache')?.isUp, false);
    // While it is known to be down, the optional one fails at once, without an open.
    cache.failOpen = undefined;
    await assert.rejects(cache.execute('SELECT 1'), SqlUnavailableError);
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(connections.find('sql', 'cache')?.isUp, true);
    await cache.execute('SELECT 1');
    // The required one tries again on its next statement.
    main.failOpen = undefined;
    await main.execute('SELECT 1');
    assert.equal(main.isConnected, true);
    await host.close();
  });
});
