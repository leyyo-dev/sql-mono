import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SQL_MYSQL_CONFIG, SqlMysql } from '@leyyo/sql-mysql';
import { mysql } from '@leyyo/sql-mysql/sdk';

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
  test('[sql-t325] off loopback ssl: false or unverified TLS is refused at attach in production; the default goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { ssl: { rejectUnauthorized: false } }],
      [{ ...OFF, ssl: true }, { ssl: { rejectUnauthorized: false } }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => SqlMysql.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      sqls.$testReset();
    }
    SqlMysql.create().configure(OFF).attach();
    sqls.$testReset();
    SqlMysql.create()
      .configure(OFF)
      .native({ ssl: { ca: 'a private CA' } })
      .attach();
    sqls.$testReset();
    SqlMysql.create()
      .configure({ ...OFF, host: '127.0.0.1', ssl: false })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[sql-t326] an exception with a reason is accepted in production, from the options or SQL_MYSQL_INSECURE_REASON', () => {
    load('production', {
      SQL_MYSQL_HOST: 'db.internal',
      SQL_MYSQL_DATABASE: 'app',
      SQL_MYSQL_USER: 'app',
      SQL_MYSQL_SSL: 'false',
      SQL_MYSQL_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = SqlMysql.create().configure(SQL_MYSQL_CONFIG).attach();
    db.$leyyo.options();
    SqlMysql.create('orders')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'mysql',
        name: 'main',
        address: 'db.internal',
        tls: 'none',
        reason: 'mTLS by the mesh',
      },
      { kind: 'mysql', name: 'orders', hasCredentials: true },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        SqlMysql.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[sql-t327] without ssl, mysql2 gets verified TLS off loopback and no TLS setting on loopback', async () => {
    load('test');
    const given: unknown[] = [];
    vi.spyOn(mysql, 'createPool').mockImplementation((options) => {
      given.push(options);
      throw new Error('no server in this test');
    });
    for (const host of ['db.internal', '127.0.0.1']) {
      const db = SqlMysql.create(host === '127.0.0.1' ? 'local' : 'main')
        .configure({ ...OFF, host })
        .attach();
      await assert.rejects(db.connect());
    }
    testMatch.same((given[0] as { ssl?: unknown }).ssl, {});
    assert.equal('ssl' in (given[1] as object), false);
  });
});
