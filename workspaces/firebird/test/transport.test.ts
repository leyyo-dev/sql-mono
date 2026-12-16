import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SQL_FIREBIRD_CONFIG, SqlFirebird } from '@leyyo/sql-firebird';
import { firebird } from '@leyyo/sql-firebird/sdk';
import type { ConnectionPool, Options } from 'node-firebird';

afterEach(() => {
  sqls.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
  vi.restoreAllMocks();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

const OFF = { host: 'db.internal', database: 'app', user: 'app', password: 'p' };

/** Spies on node-firebird's pool: it gives no connection, so the open fails after the options. */
function spyPool(): { readonly options: () => Options[] } {
  const pool = vi.spyOn(firebird, 'pool').mockImplementation(
    () =>
      ({
        on: () => undefined,
        getAsync: () => Promise.reject(new Error('no server in this test')),
        destroyAsync: () => Promise.resolve(),
      }) as unknown as ConnectionPool,
  );
  return { options: () => pool.mock.calls.map((i) => i[1] as Options) };
}

describe('transport policy (common-1660)', () => {
  test('[sql-t400] off loopback every Firebird connection is refused without an exception; loopback goes', () => {
    load('production');
    for (const options of [OFF, { ...OFF, ssl: true }, { ...OFF, ssl: false }]) {
      assert.equal(
        testTool.codeOf(() => SqlFirebird.create().configure(options).attach()),
        'leyyo.core.transport.refused',
      );
      sqls.$testReset();
    }
    for (const [options, native] of [
      [{ ...OFF, host: '127.0.0.1' }, {}],
      [{ ...OFF, host: 'localhost', ssl: false }, {}],
      [OFF, { socketPath: '/tmp/firebird.sock' }],
    ] as const) {
      SqlFirebird.create().configure(options).native(native).attach();
      sqls.$testReset();
    }
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[sql-t401] an exception with a reason is accepted in production, from the options or SQL_FIREBIRD_INSECURE_REASON', () => {
    load('production', {
      SQL_FIREBIRD_HOST: 'db.internal',
      SQL_FIREBIRD_DATABASE: 'app',
      SQL_FIREBIRD_USER: 'app',
      SQL_FIREBIRD_INSECURE_REASON: 'a closed network',
    });
    const db = SqlFirebird.create().configure(SQL_FIREBIRD_CONFIG).attach();
    db.$leyyo.options();
    SqlFirebird.create('orders')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'firebird',
        name: 'main',
        address: 'db.internal:3050',
        tls: 'unverified',
        hasCredentials: false,
        reason: 'a closed network',
      },
      { kind: 'firebird', name: 'orders', tls: 'none', hasCredentials: true },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        SqlFirebird.create('blank')
          .configure({ ...OFF, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[sql-t402] the pool gets the options over .native(...), the timeouts and the wire encryption', async () => {
    load('test');
    const spy = spyPool();
    const local = SqlFirebird.create('local')
      .configure({ ...OFF, host: '127.0.0.1' })
      .native({ role: 'READER', port: 1 })
      .attach();
    await assert.rejects(local.connect());
    const remote = SqlFirebird.create('remote')
      .configure({
        ...OFF,
        port: 3051,
        pool: { min: 1, max: 4, idleTimeoutMs: 5000, acquireTimeoutMs: 0 },
        connectTimeoutMs: 0,
        insecure: { reason: 'test' },
      })
      .attach();
    await assert.rejects(remote.connect());
    const plain = SqlFirebird.create('plain')
      .configure({ ...OFF, host: '127.0.0.1', ssl: false })
      .attach();
    await assert.rejects(plain.connect());
    const [first, second, third] = spy.options();
    testMatch.like(first, {
      host: '127.0.0.1',
      port: 3050,
      database: 'app',
      user: 'app',
      password: 'p',
      role: 'READER',
      connectTimeout: 10000,
      queueTimeoutMillis: 10000,
      wireCrypt: 1,
      encoding: 'UTF8',
      lowercase_keys: false,
    });
    testMatch.like(second, {
      port: 3051,
      min: 1,
      idleTimeoutMillis: 5000,
      connectTimeout: 0,
      queueTimeoutMillis: 0,
      wireCrypt: 2,
    });
    testMatch.like(third, { wireCrypt: 0 });
  });

  test('[sql-t409] the login is SRP only, never Legacy_Auth, unless authPlugins of .native(...) says otherwise', async () => {
    load('test');
    const spy = spyPool();
    const strict = SqlFirebird.create('strict')
      .configure({ ...OFF, host: '127.0.0.1' })
      .attach();
    await assert.rejects(strict.connect());
    const legacy = SqlFirebird.create('legacy')
      .configure({ ...OFF, host: '127.0.0.1' })
      .native({ authPlugins: ['Srp256', 'Legacy_Auth'] })
      .attach();
    await assert.rejects(legacy.connect());
    const [first, second] = spy.options();
    assert.deepEqual(first?.authPlugins, ['Srp512', 'Srp384', 'Srp256', 'Srp']);
    assert.deepEqual(second?.authPlugins, ['Srp256', 'Legacy_Auth']);
  });
});
