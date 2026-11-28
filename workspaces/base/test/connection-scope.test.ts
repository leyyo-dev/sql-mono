import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlConnectionScopeItems,
  SqlHost,
  sqls,
  SqlSetup,
  type SqlConnectionScope,
  type SqlFileOptions,
} from '@leyyo/sql';
import en from '../src/assets/i18n/en.json' with { type: 'json' };
import { FakeConfig, FakeDatabase, type FakeNative } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('connection scope', () => {
  test('[sql-t299] a connection runs for the process; a driver without request refuses it at attach', async () => {
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure({ file: ':memory:' }).attach();
    const given = FakeDatabase.create('given')
      .configure({ file: ':memory:', connectionScope: 'process' })
      .attach();
    await main.connect();
    onTestFinished(() => main.close());
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    assert.equal(
      testTool.codeOf(() =>
        FakeDatabase.create('edge')
          .configure({ file: ':memory:', connectionScope: 'request' })
          .attach(),
      ),
      'leyyo.sql.unsupported-scope',
    );
  });

  test('[sql-t300] a driver that runs per request takes the request scope, never eager', async () => {
    config.load({ sources: [testTool.source()] });
    const edge = EdgeDatabase.create('edge')
      .configure({ file: ':memory:', connectionScope: 'request' })
      .attach();
    assert.equal(edge.connectionScope, 'request');
    assert.equal(edge.$leyyo.isEager(), false);
    // `eager: true` is refused at attach, `SQL_EAGER` at start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeDatabase.create('eager')
          .configure({ file: ':memory:', connectionScope: 'request', eager: true })
          .attach(),
      ),
      'leyyo.sql.eager-request',
    );
    sqls.$testReset();
    config.$testReset();
    EdgeDatabase.create('edge')
      .configure({ file: ':memory:', connectionScope: 'request' })
      .attach();
    config.load({ sources: [testTool.source({ SQL_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new SqlHost().connect()),
      'leyyo.sql.eager-request',
    );
  });

  test('[sql-t301] every connection scope has a text', () => {
    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.sql.SqlConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...SqlConnectionScopeItems].sort());
  });
});

/** A driver that opens a client per request, as an edge driver would. */
class EdgeDatabase extends FakeDatabase {
  static override create(
    name?: string,
  ): SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative> {
    return new SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (settings, n, library) => new EdgeDatabase(n, settings, library),
      FakeConfig,
    );
  }

  protected override get connectionScopes(): readonly SqlConnectionScope[] {
    return ['process', 'request'];
  }
}
