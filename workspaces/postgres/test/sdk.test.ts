import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { SqlHost, sqls } from '@leyyo/sql';

/** Whether the library was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// A stand-in of the library that tells when it is loaded; no server is needed.
vi.mock('pg', () => {
  library.isLoaded = true;
  return {
    default: {
      Pool: function Pool() {
        return undefined;
      },
    },
  };
});

afterEach(async () => {
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('the entries of the package', () => {
  test('[sql-t337] the main entry and a connection never used load no pg; the /sdk entry gives it', async () => {
    const { SqlPostgres } = await import('@leyyo/sql-postgres');
    assert.equal(library.isLoaded, false);
    config.load({ sources: [testTool.source()] });
    const main = SqlPostgres.create()
      .configure({ host: 'localhost', database: 'x', user: 'x', password: 'x' })
      .attach();
    const host = new SqlHost();
    await host.connect();
    assert.equal(main.isConnected, false);
    await host.close();
    assert.equal(library.isLoaded, false);
    const sdk = await import('@leyyo/sql-postgres/sdk');
    assert.equal(library.isLoaded, true);
    assert.equal(typeof sdk.pg.Pool, 'function');
  });
});
