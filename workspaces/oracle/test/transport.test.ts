import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SQL_ORACLE_CONFIG, SqlOracle } from '@leyyo/sql-oracle';
import { oracledb } from '@leyyo/sql-oracle/sdk';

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
const AUTH = { user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[sql-t331] off loopback plain TCP or TCPS without the name check is refused at attach in production; TCPS goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { pool: { sslServerDNMatch: false } }],
      [{ ...AUTH, connectString: 'db.internal:1521/app' }, {}],
      [{ ...AUTH, connectString: 'tcps://db.internal/app?ssl_server_dn_match=off' }, {}],
      [
        {
          ...AUTH,
          connectString:
            '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.internal)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=app)))',
        },
        {},
      ],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => SqlOracle.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      sqls.$testReset();
    }
    for (const options of [
      OFF,
      { ...AUTH, connectString: 'tcps://db.internal:2484/app' },
      {
        ...AUTH,
        connectString:
          '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=db.internal)(PORT=2484))(CONNECT_DATA=(SERVICE_NAME=app)))',
      },
      { ...AUTH, connectString: 'localhost:1521/xe' },
      { ...OFF, host: '127.0.0.1', ssl: false },
    ]) {
      SqlOracle.create().configure(options).attach();
      sqls.$testReset();
    }
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[sql-t332] an exception with a reason is accepted in production, from the options or SQL_ORACLE_INSECURE_REASON', () => {
    load('production', {
      SQL_ORACLE_HOST: 'db.internal',
      SQL_ORACLE_DATABASE: 'app',
      SQL_ORACLE_USER: 'app',
      SQL_ORACLE_SSL: 'false',
      SQL_ORACLE_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = SqlOracle.create().configure(SQL_ORACLE_CONFIG).attach();
    db.$leyyo.options();
    SqlOracle.create('orders')
      .configure({
        ...AUTH,
        connectString: 'db.internal:1521/app',
        insecure: { reason: 'legacy server on a closed network' },
      })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'oracle',
        name: 'main',
        address: 'db.internal',
        tls: 'none',
        reason: 'mTLS by the mesh',
      },
      { kind: 'oracle', name: 'orders', hasCredentials: true },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        SqlOracle.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[sql-t333] without ssl, the connect string is tcps:// off loopback and plain on loopback', async () => {
    load('test');
    const createPool = vi
      .spyOn(oracledb, 'createPool')
      .mockRejectedValue(new Error('no server in this test'));
    for (const host of ['db.internal', '127.0.0.1']) {
      const db = SqlOracle.create(host === '127.0.0.1' ? 'local' : 'main')
        .configure({ ...OFF, host })
        .attach();
      await assert.rejects(db.connect());
    }
    const given = createPool.mock.calls.map((i) => String(i[0].connectString));
    assert.match(given[0] ?? '', /^tcps:\/\/db\.internal\/app/);
    assert.match(given[1] ?? '', /^127\.0\.0\.1\/app/);
  });
});
