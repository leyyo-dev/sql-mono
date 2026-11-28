import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHookTool } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, type SourceOpened, type SqlServerOptions, type SqlSettings } from '@leyyo/sql';
import { SqlPostgres, SqlPostgresConfig, SqlPostgresSetup } from '@leyyo/sql-postgres';

/** The pool of pg, as the driver types it. */
type Pool = SqlPostgres['native'];

/** SqlPostgres without a server: `open` gives a stand-in pool, `shut` does nothing. */
class OfflinePostgres extends SqlPostgres {
  static override create(name?: string): SqlPostgresSetup {
    return new SqlPostgresSetup(
      name,
      (settings, n, library) => new OfflinePostgres(n, settings, library),
      SqlPostgresConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlServerOptions, SqlServerOptions>,
    library: object | undefined,
  ) {
    super(name, settings, library);
  }

  protected override open(): Promise<Pool> {
    return Promise.resolve({} as Pool);
  }

  protected override shut(): Promise<void> {
    return Promise.resolve();
  }
}

const KEY = { id: 'k1', secret: 'sql-hook-key' };

const SQL: SqlServerOptions = {
  host: 'db.local',
  database: 'app',
  user: 'app',
  password: 'Foobar123!!',
  pool: { max: 5 },
};

afterEach(() => {
  sqls.$testReset();
});

describe('hooks', () => {
  test('[sql-t237] the password of the config arrives as a digest, never in clear', async () => {
    const got: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void got.push(e) }, { digestKey: KEY });
    const db = OfflinePostgres.create().configure(SQL).native({ application_name: 'x' }).attach();
    await db.connect();
    await testTool.settle();
    const [event] = got;
    testMatch.like(event, {
      area: 'sql',
      tech: 'postgres',
      name: 'main',
      given: 'options',
      hasNative: true,
      fields: { host: 'db.local', database: 'app', user: 'app', pool: { max: 5 } },
    });
    testMatch.same(event?.fields['password'], sourceHookTool.digest('Foobar123!!', KEY));
    assert.ok(!JSON.stringify(event).includes('Foobar123'));
    await db.close();
  });

  test('[sql-t238] without a digest key the password is left out', async () => {
    const got: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void got.push(e) });
    const db = OfflinePostgres.create().configure(SQL).attach();
    await db.connect();
    await testTool.settle();
    assert.equal(got[0]?.fields['password'], undefined);
    testMatch.same(got[0]?.omitted, ['password']);
    assert.ok(!JSON.stringify(got[0]).includes('Foobar123'));
    await db.close();
  });
});
