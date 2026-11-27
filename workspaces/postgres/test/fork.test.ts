import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SqlPostgres, SqlPostgresConfig } from '@leyyo/sql-postgres';

afterEach(async () => {
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const FORK_CONFIG = 'sql.test.ForkPostgresConfig';

/** A driver built on SqlPostgres, as vector-postgres or search-postgres fork its config. */
@Config(FORK_CONFIG, { prefix: 'SQLT_FORK', onDemand: true, fallback: 'SQL_POSTGRES' })
class ForkPostgresConfig extends SqlPostgresConfig {}

const SERVER = {
  SQL_POSTGRES_HOST: 'localhost',
  SQL_POSTGRES_DATABASE: 'x',
  SQL_POSTGRES_USER: 'x',
  SQLT_FORK_PASSWORD: 'x',
};

describe('a fork of the config', () => {
  test('[sql-t312] a fork with fallback SQL_POSTGRES reads SQL_POSTGRES_EAGER when its own _EAGER is unset; its own key wins', () => {
    config.load({ sources: [testTool.source({ ...SERVER, SQL_POSTGRES_EAGER: 'true' }, 'env')] });
    assert.equal(config.get(ForkPostgresConfig).eager, true);
    // The fork's values reach the connection a driver built on SqlPostgres opens.
    const fallen = SqlPostgres.create().configure(config.get(ForkPostgresConfig)).attach();
    assert.equal(fallen.$leyyo.isEager(), true);
    sqls.$testReset();
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ ...SERVER, SQL_POSTGRES_EAGER: 'true', SQLT_FORK_EAGER: 'false' }, 'env'),
      ],
    });
    assert.equal(config.get(ForkPostgresConfig).eager, false);
    const own = SqlPostgres.create().configure(config.get(ForkPostgresConfig)).attach();
    assert.equal(own.$leyyo.isEager(), false);
  });
});
