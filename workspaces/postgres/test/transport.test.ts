import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SQL_POSTGRES_CONFIG, SqlPostgres } from '@leyyo/sql-postgres';
import { pg } from '@leyyo/sql-postgres/sdk';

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

describe('transport policy (common-1660)', () => {
  test('[sql-t321] off loopback ssl: false or unverified TLS is refused at attach in production; the default goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { ssl: { rejectUnauthorized: false } }],
      [{ ...OFF, ssl: true }, { ssl: { rejectUnauthorized: false } }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => SqlPostgres.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      sqls.$testReset();
    }
    SqlPostgres.create().configure(OFF).attach();
    sqls.$testReset();
    SqlPostgres.create()
      .configure(OFF)
      .native({ ssl: { ca: 'a private CA' } })
      .attach();
    sqls.$testReset();
    SqlPostgres.create()
      .configure({ ...OFF, host: '127.0.0.1', ssl: false })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[sql-t322] an exception with a reason is accepted in production, from the options or SQL_POSTGRES_INSECURE_REASON', () => {
    load('production', {
      SQL_POSTGRES_HOST: 'db.internal',
      SQL_POSTGRES_DATABASE: 'app',
      SQL_POSTGRES_USER: 'app',
      SQL_POSTGRES_SSL: 'false',
      SQL_POSTGRES_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = SqlPostgres.create().configure(SQL_POSTGRES_CONFIG).attach();
    db.$leyyo.options();
    SqlPostgres.create('orders')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    assert.equal(transportPolicy.exceptions().length, 2);
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'postgres',
        name: 'main',
        address: 'db.internal',
        tls: 'none',
        reason: 'mTLS by the mesh',
      },
      { kind: 'postgres', name: 'orders', hasCredentials: true },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        SqlPostgres.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[sql-t323] without ssl, pg gets verified TLS off loopback and no TLS setting on loopback', async () => {
    load('test');
    const given: unknown[] = [];
    vi.spyOn(pg, 'Pool').mockImplementation(function (this: unknown, options: unknown) {
      given.push(options);
      throw new Error('no server in this test');
    });
    for (const host of ['db.internal', '127.0.0.1']) {
      const db = SqlPostgres.create(host === '127.0.0.1' ? 'local' : 'main')
        .configure({ ...OFF, host })
        .attach();
      await assert.rejects(db.connect());
    }
    assert.equal((given[0] as { ssl?: unknown }).ssl, true);
    assert.equal('ssl' in (given[1] as object), false);
  });

  test('[sql-t334] an empty host is localhost, given to pg and checked on loopback; it never reaches PGHOST', async () => {
    load('production');
    const given: unknown[] = [];
    vi.spyOn(pg, 'Pool').mockImplementation(function (this: unknown, options: unknown) {
      given.push(options);
      throw new Error('no server in this test');
    });
    const db = SqlPostgres.create()
      .configure({ ...OFF, host: '', ssl: false })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
    await assert.rejects(db.connect());
    testMatch.like(given[0], { host: 'localhost', ssl: false });
  });

  test('[sql-t335] a connectionString of .native(...) is checked by its own host and port, as pg connects there', () => {
    load('production');
    assert.equal(
      testTool.codeOf(() =>
        SqlPostgres.create()
          .configure({ ...OFF, host: '127.0.0.1', ssl: false })
          .native({ connectionString: 'postgres://app:p@db.internal:6432/app' })
          .attach(),
      ),
      'leyyo.core.transport.refused',
    );
    sqls.$testReset();
    SqlPostgres.create('orders')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server on a closed network' } })
      .native({ connectionString: 'postgres://app@[fd00::7]:6432/app?port=6433' })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [{ name: 'orders', address: '[fd00::7]:6433' }]);
    sqls.$testReset();
    for (const connectionString of [
      'postgres://app@localhost/app',
      'postgres://app@db.internal/app?host=/var/run/postgresql',
      'socket:/var/run/postgresql?db=app',
      '/var/run/postgresql app',
    ]) {
      SqlPostgres.create()
        .configure({ ...OFF, ssl: false })
        .native({ connectionString })
        .attach();
      sqls.$testReset();
    }
    assert.equal(
      testTool.codeOf(() =>
        SqlPostgres.create()
          .configure({ ...OFF, host: '127.0.0.1' })
          .native({ connectionString: 'postgres://app@/app' })
          .attach(),
      ),
      'leyyo.core.transport.invalid',
    );
    assert.equal(transportPolicy.exceptions().length, 1);
  });

  test('[sql-t390] a connectionString of .native(...) that sets TLS itself is refused; one without is taken', () => {
    load('production');
    for (const connectionString of [
      'postgres://app@db.internal/app?sslmode=disable',
      'postgres://app@db.internal/app?sslmode=no-verify',
      'postgres://app@db.internal/app?ssl=0',
      'postgres://app@/app?host=db.internal&sslrootcert=/etc/ca.pem',
    ]) {
      assert.equal(
        testTool.codeOf(() =>
          SqlPostgres.create().configure(OFF).native({ connectionString }).attach(),
        ),
        'leyyo.sql.postgres.connection-string-tls',
        connectionString,
      );
      sqls.$testReset();
    }
    SqlPostgres.create()
      .configure(OFF)
      .native({ connectionString: 'postgres://app@db.internal/app?application_name=orders' })
      .attach();
  });
});
