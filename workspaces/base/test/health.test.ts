import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { config, connections, Injectable } from '@leyyo/core';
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
  it('[5.1.1] every connection gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    const host = new SqlHost();
    await host.connect();
    expect((await health.check()).components['sql-main']).toMatchObject({
      status: 'UP',
      critical: false,
    });
    await main.close();
    await host.close();
  });

  it('[5.1.2] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeDatabase.create('cache').configure({ file: ':memory:' }).optional().attach();
    cache.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new SqlHost();
    await host.connect();
    expect((await health.check()).components['sql-cache']).toMatchObject({
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await expect(cache.execute('SELECT 1')).rejects.toBeInstanceOf(SqlUnavailableError);
    cache.failOpen = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(connections.find('sql', 'cache')?.isUp).toBe(true);
    await cache.execute('SELECT 1');
    await host.close();
  });

  it('[5.1.3] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    await expect(new SqlHost().connect()).rejects.toBeInstanceOf(SqlUnavailableError);
  });

  it('[5.1.4] the classes that inject a connection are its users', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    FakeDatabase.create('friends').configure({ file: ':memory:' }).attach();
    @Injectable()
    class FriendRepo {
      @InjectSql('friends') accessor db!: SqlBase;
    }
    const host = new SqlHost();
    await host.connect();
    expect(new FriendRepo().db.name).toBe('friends');
    expect((await health.check()).components['sql-friends']).toMatchObject({
      required: true,
      usedBy: ['FriendRepo'],
    });
    await host.close();
  });

  it('[5.1.5] refused credentials or a statement timeout fail that call only; the connection stays up', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeDatabase.create('cache').configure({ file: ':memory:' }).optional().attach();
    const host = new SqlHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [FakeLibraryError, unknown, number | undefined][] = [
      [fakeLibraryError('auth', 'permission denied'), SqlAuthenticationError, undefined],
      [
        fakeLibraryError('timeout', 'canceling statement due to statement timeout'),
        SqlTimeoutError,
        504,
      ],
    ];
    for (const [error, cls, status] of cases) {
      cache.native.next = error;
      const failure = await cache.execute('SELECT 1').catch((e: unknown) => e);
      expect(failure, error.message).toBeInstanceOf(cls);
      expect(failure, error.message).not.toBeInstanceOf(SqlUnavailableError);
      expect((failure as SqlTimeoutError).params['$status'], error.message).toBe(status);
      expect(connections.find('sql', 'cache')?.isUp, error.message).toBe(true);
    }
    await expect(cache.execute('SELECT 1')).resolves.toBeDefined();
  });
});
