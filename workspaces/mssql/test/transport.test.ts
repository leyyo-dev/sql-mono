import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SQL_MSSQL_CONFIG, SqlMssql } from '@leyyo/sql-mssql';
import { mssql } from '@leyyo/sql-mssql/sdk';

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
  test('[sql-t328] off loopback ssl: false, encrypt: false or trustServerCertificate is refused at attach in production; the default goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { options: { encrypt: false } }],
      [OFF, { options: { trustServerCertificate: true } }],
      [{ ...OFF, ssl: true }, { options: { trustServerCertificate: true } }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => SqlMssql.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      sqls.$testReset();
    }
    SqlMssql.create().configure(OFF).attach();
    sqls.$testReset();
    SqlMssql.create()
      .configure({ ...OFF, host: '127.0.0.1', ssl: false })
      .native({ options: { trustServerCertificate: true } })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[sql-t329] an exception with a reason is accepted in production, from the options or SQL_MSSQL_INSECURE_REASON', () => {
    load('production', {
      SQL_MSSQL_HOST: 'db.internal',
      SQL_MSSQL_DATABASE: 'app',
      SQL_MSSQL_USER: 'app',
      SQL_MSSQL_SSL: 'false',
      SQL_MSSQL_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = SqlMssql.create().configure(SQL_MSSQL_CONFIG).attach();
    db.$leyyo.options();
    SqlMssql.create('orders')
      .configure({ ...OFF, insecure: { reason: 'legacy server on a closed network' } })
      .native({ options: { trustServerCertificate: true } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'mssql',
        name: 'main',
        address: 'db.internal',
        tls: 'none',
        reason: 'mTLS by the mesh',
      },
      { kind: 'mssql', name: 'orders', tls: 'unverified', hasCredentials: true },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        SqlMssql.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test("[sql-t330] without ssl, tedious gets encrypt: true off loopback and mssql's default on loopback", async () => {
    load('test');
    vi.spyOn(mssql.ConnectionPool.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(mssql.ConnectionPool.prototype, 'close').mockResolvedValue(undefined);
    const encryptOf = async (host: string): Promise<unknown> => {
      const db = SqlMssql.create(host === '127.0.0.1' ? 'local' : 'main')
        .configure({ ...OFF, host })
        .attach();
      await db.connect();
      // mssql keeps the config it was built with; its type does not name it.
      const pool = db.native as unknown as { readonly config: { options: object } };
      return 'encrypt' in pool.config.options ? pool.config.options.encrypt : 'unset';
    };
    assert.equal(await encryptOf('db.internal'), true);
    assert.equal(await encryptOf('127.0.0.1'), 'unset');
  });
});
