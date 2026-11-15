import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, Injectable } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  InjectSql,
  SqlAuthenticationError,
  SqlHost,
  sqls,
  SqlTimeoutError,
  SqlUnavailableError,
  type SqlBase,
} from '@leyyo/sql';
import { FakeDatabase, fakeLibraryError, type FakeLibraryError } from './fake.ts';

afterEach(() => {
  vi.useRealTimers();
  connections.$testReset();
  sqls.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[5.1] health checks', () => {
  test('[5.1.1] every connection gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    const host = new SqlHost();
    await host.connect();
    testMatch.like((await health.check()).components['sql-main'], {
      status: 'UP',
      critical: false,
    });
    await main.close();
    await host.close();
  });

  test('[5.1.2] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [testTool.source()] });
    const cache = FakeDatabase.create('cache').configure({ file: ':memory:' }).optional().attach();
    cache.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new SqlHost();
    await host.connect();
    testMatch.like((await health.check()).components['sql-cache'], {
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

  test('[5.1.3] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    await assert.rejects(new SqlHost().connect(), SqlUnavailableError);
  });

  test('[5.1.4] the classes that inject a connection are its users', async () => {
    config.load({ sources: [testTool.source()] });
    FakeDatabase.create('friends').configure({ file: ':memory:' }).attach();
    @Injectable()
    class FriendRepo {
      @InjectSql('friends') accessor db!: SqlBase;
    }
    const host = new SqlHost();
    await host.connect();
    assert.equal(new FriendRepo().db.name, 'friends');
    testMatch.like((await health.check()).components['sql-friends'], {
      required: true,
      usedBy: ['FriendRepo'],
    });
    await host.close();
  });

  test('[5.1.5] refused credentials or a statement timeout fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeDatabase.create('cache').configure({ file: ':memory:' }).optional().attach();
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
});
