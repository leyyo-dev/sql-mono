import { afterEach, describe, expect, it } from 'vitest';
import { sourceHookTool } from '@leyyo/core';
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

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const KEY = { id: 'k1', secret: 'sql-hook-key' };

const SQL: SqlServerOptions = {
  host: 'db.local',
  database: 'app',
  user: 'app',
  password: 'Fener77!!',
  pool: { max: 5 },
};

afterEach(() => {
  sqls.$testReset();
});

describe('[4.1] hooks', () => {
  it('[4.1.1] the password of the config arrives as a digest, never in clear', async () => {
    const got: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void got.push(e) }, { digestKey: KEY });
    const db = OfflinePostgres.create().configure(SQL).native({ application_name: 'x' }).attach();
    await db.connect();
    await settle();
    const [event] = got;
    expect(event).toMatchObject({
      area: 'sql',
      tech: 'postgres',
      name: 'main',
      given: 'options',
      hasNative: true,
      fields: { host: 'db.local', database: 'app', user: 'app', pool: { max: 5 } },
    });
    expect(event?.fields['password']).toEqual(sourceHookTool.digest('Fener77!!', KEY));
    expect(JSON.stringify(event)).not.toContain('Fener77');
    await db.close();
  });

  it('[4.1.2] without a digest key the password is left out', async () => {
    const got: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void got.push(e) });
    const db = OfflinePostgres.create().configure(SQL).attach();
    await db.connect();
    await settle();
    expect(got[0]?.fields['password']).toBeUndefined();
    expect(got[0]?.omitted).toEqual(['password']);
    expect(JSON.stringify(got[0])).not.toContain('Fener77');
    await db.close();
  });
});
