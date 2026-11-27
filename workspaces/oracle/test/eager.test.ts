import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlHost, sqls } from '@leyyo/sql';
import { SqlOracle, type SqlOracleOptions } from '@leyyo/sql-oracle';

// oracledb is stubbed: no Instant Client is loaded and no server is reached. Its pool hands out
// connections that close without a server.
const oracle = vi.hoisted(() => {
  const close = vi.fn(() => Promise.resolve());
  const pool = { getConnection: vi.fn(() => Promise.resolve({ close })), close };
  return { initOracleClient: vi.fn(), createPool: vi.fn(() => Promise.resolve(pool)) };
});

vi.mock('oracledb', () => ({ default: oracle }));

afterEach(async () => {
  vi.clearAllMocks();
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const SQL: SqlOracleOptions = { host: 'localhost', database: 'xe', user: 'x', password: 'x' };
const LIB_DIR = '/opt/oracle/instantclient';

describe('thick mode at start', () => {
  test('[sql-t311] a thick connection (libDir) opens at start by default; its own eager: false or SQL_EAGER=false keeps it for its first use', async () => {
    const init = oracle.initOracleClient;
    config.load({ sources: [testTool.source()] });
    const thick = SqlOracle.create()
      .configure({ ...SQL, libDir: LIB_DIR })
      .attach();
    const thin = SqlOracle.create('thin').configure(SQL).attach();
    const held = SqlOracle.create('held')
      .configure({ ...SQL, libDir: LIB_DIR, eager: false })
      .attach();
    const host = new SqlHost();
    await host.connect();
    try {
      testMatch.same([thick.isConnected, thin.isConnected, held.isConnected], [true, false, false]);
      // Instant Client was loaded once, at start, from the folder of the thick connection.
      assert.equal(init.mock.calls.length, 1);
      testMatch.like(init.mock.calls[0]?.[0], { libDir: LIB_DIR });
      assert.equal(connections.find('sql', 'held')?.isIdle, true);
    } finally {
      await host.close();
    }
    sqls.$testReset();
    connections.$testReset();
    config.$testReset();
    // The area key wins over the thick mode's default.
    config.load({ sources: [testTool.source({ SQL_EAGER: 'false' }, 'env')] });
    const off = SqlOracle.create()
      .configure({ ...SQL, libDir: LIB_DIR })
      .attach();
    const offHost = new SqlHost();
    await offHost.connect();
    try {
      assert.equal(off.isConnected, false);
      assert.equal(off.$leyyo.isEager(), false);
    } finally {
      await offHost.close();
    }
  });
});
