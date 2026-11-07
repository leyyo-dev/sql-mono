import { afterEach, describe, expect, it } from 'vitest';
import { container, DeveloperError, Injectable, Token } from '@leyyo/core';
import {
  SqlConstraintError,
  SqlDatabase,
  SqlSetup,
  sqls,
  type SqlFileOptions,
  type SqlParams,
  type SqlResult,
  type SqlServerOptions,
} from '@leyyo/sql';
import { InjectKnex, knexes, SqlKnex, SqlKnexHost } from '@leyyo/sql-knex';
import { SqliteDatabase } from '@leyyo/sql-sqlite';
import type { Knex } from 'knex';

/** The key of a developer error, or `undefined` for anything else. */
async function codeOf(call: () => unknown): Promise<string | undefined> {
  try {
    await call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** A connection that records what it is given; its `tech` is the driver it stands for. */
class RecordingDatabase extends SqlDatabase<{ calls: { sql: string; params?: SqlParams }[] }> {
  static create(tech: string, name?: string): SqlSetup<RecordingDatabase, SqlFileOptions> {
    return new SqlSetup(name, (_o, n) => new RecordingDatabase(tech, n));
  }

  protected constructor(tech: string, name: string | undefined) {
    super(tech, name);
  }

  protected open(): Promise<{ calls: { sql: string; params?: SqlParams }[] }> {
    return Promise.resolve({ calls: [] });
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected run<R>(
    native: { calls: { sql: string; params?: SqlParams }[] },
    sql: string,
    params?: SqlParams,
  ): Promise<SqlResult<R>> {
    native.calls.push(params === undefined ? { sql } : { sql, params });
    return Promise.resolve({ rows: [], affected: 1 });
  }

  protected errorClassOf(): undefined {
    return undefined;
  }
}

const FILE: SqlFileOptions = { file: ':memory:' };

afterEach(async () => {
  await Promise.allSettled(sqls.list().map((d) => d.close()));
  sqls.$testReset();
  knexes.$testReset();
});

describe('[2.1] setup and the pool', () => {
  it('[2.1.1] takes the connection by its name, its token or itself, at bootstrap', async () => {
    const byName = SqlKnex.create('by-name').database('main').attach();
    const token = new Token<SqlDatabase>('leyyo.sql.test.main');
    const byToken = SqlKnex.create('by-token').database(token).attach();
    const main = SqliteDatabase.create('main').sql(FILE).attach();
    container.$testOverride(token, { useValue: main });
    const byObject = SqlKnex.create('by-object').database(main).attach();
    expect(await codeOf(() => byName.database)).toBe('leyyo.sql.knex.not-resolved');
    new SqlKnexHost().resolve();
    expect([byName.database, byToken.database, byObject.database]).toEqual([main, main, main]);
    expect(knexes.get('by-name')).toBe(byName);
    expect(knexes.list()).toEqual([byName, byToken, byObject]);
  });

  it('[2.1.2] a missing connection stops the start', async () => {
    SqlKnex.create().database('nowhere').attach();
    expect(
      await codeOf(() => {
        new SqlKnexHost().resolve();
      }),
    ).toBe('leyyo.sql.not-found');
  });

  it('[2.1.3] .database() is required and called once; a setup is attached once', async () => {
    expect(await codeOf(() => SqlKnex.create('a').attach())).toBe('leyyo.sql.knex.missing-options');
    expect(await codeOf(() => SqlKnex.create('b').database('x').database('y'))).toBe(
      'leyyo.sql.knex.repeated-option',
    );
    const setup = SqlKnex.create('c').database('x');
    setup.attach();
    expect(await codeOf(() => setup.attach())).toBe('leyyo.sql.knex.attached');
    expect(await codeOf(() => SqlKnex.create('c').database('x').attach())).toBe(
      'leyyo.sql.knex.duplicate-name',
    );
  });

  it('[2.1.4] a setup never attached stops the start', async () => {
    SqlKnex.create('lost');
    expect(
      await codeOf(() => {
        new SqlKnexHost().resolve();
      }),
    ).toBe('leyyo.sql.knex.not-attached');
  });

  it('[2.1.5] injects a knex by its name', () => {
    @Injectable()
    class ReportService {
      @InjectKnex() accessor main!: SqlKnex;
      @InjectKnex('reports') accessor reports!: SqlKnex;
    }
    const service = new ReportService();
    const main = SqlKnex.create().database('x').attach();
    const reports = SqlKnex.create('reports').database('x').attach();
    expect(service.main).toBe(main);
    expect(service.reports).toBe(reports);
  });
});

describe('[2.2] execute on SQLite', () => {
  it('[2.2.1] runs queries and schema changes through the connection', async () => {
    const db = SqliteDatabase.create().sql(FILE).attach();
    const kx = SqlKnex.create().database(db).attach();
    new SqlKnexHost().resolve();
    await db.connect();
    const k = kx.native;
    await kx.execute(
      k.schema.createTable('users', (t) => {
        t.integer('id').primary();
        t.string('name').notNullable().unique();
      }),
    );
    expect((await kx.execute(k('users').insert({ id: 1, name: 'one' }))).affected).toBe(1);
    expect((await kx.execute(k('users').insert({ id: 2, name: 'two' }))).affected).toBe(1);
    const result = await kx.execute<{ id: number; name: string }>(
      k('users').select('id', 'name').where('id', '>', 1),
    );
    expect(result.rows).toEqual([{ id: 2, name: 'two' }]);
  });

  it('[2.2.2] errors are the error classes of the connection', async () => {
    const db = SqliteDatabase.create().sql(FILE).attach();
    const kx = SqlKnex.create().database(db).attach();
    new SqlKnexHost().resolve();
    await db.connect();
    await kx.execute(kx.native.raw('CREATE TABLE t (id INTEGER PRIMARY KEY)'));
    await kx.execute(kx.native('t').insert({ id: 1 }));
    await expect(kx.execute(kx.native('t').insert({ id: 1 }))).rejects.toThrow(SqlConstraintError);
  });
});

describe('[2.3] placeholders of each driver', () => {
  it('[2.3.1] a query reaches the connection in its own placeholders', async () => {
    const cases: [string, string][] = [
      ['mssql', 'select [id] from [users] where [id] = @p0 and [name] = @p1'],
      ['sqlite', 'select `id` from `users` where `id` = ? and `name` = ?'],
    ];
    for (const [tech, sql] of cases) {
      const db = RecordingDatabase.create(tech, tech).sql(FILE).attach();
      const kx = SqlKnex.create(tech).database(db).attach();
      new SqlKnexHost().resolve();
      await db.connect();
      await kx.execute(kx.native('users').select('id').where({ id: 1, name: 'a' }));
      expect(db.native.calls).toEqual([{ sql, params: [1, 'a'] }]);
    }
  });

  it('[2.3.2] a driver without a knex client needs one in .knex()', async () => {
    const db = RecordingDatabase.create('other').sql(FILE).attach();
    const kx = SqlKnex.create().database(db).attach();
    new SqlKnexHost().resolve();
    await db.connect();
    expect(await codeOf(() => kx.native)).toBe('leyyo.sql.knex.unknown-client');
  });
});

/** A native pool that records each connection knex asks for and refuses it. */
interface FakePool {
  readonly asked: string[];
  connect(): Promise<never>;
  getConnection(callback: (e: unknown) => void): void;
}

/** A connection whose `native` stands for the pool of a pg or mysql2 driver. */
class PoolDatabase extends SqlDatabase<FakePool> {
  static create(tech: string, name?: string): SqlSetup<PoolDatabase, SqlFileOptions> {
    return new SqlSetup(name, (_o, n) => new PoolDatabase(tech, n));
  }

  protected constructor(tech: string, name: string | undefined) {
    super(tech, name);
  }

  protected open(): Promise<FakePool> {
    const asked: string[] = [];
    return Promise.resolve({
      asked,
      connect: () => {
        asked.push('connect');
        return Promise.reject(new Error('refused'));
      },
      getConnection: (callback) => {
        asked.push('getConnection');
        callback(new Error('refused'));
      },
    });
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected run<R>(): Promise<SqlResult<R>> {
    return Promise.resolve({ rows: [], affected: 0 });
  }

  protected errorClassOf(): undefined {
    return undefined;
  }
}

describe('[2.4] drivers of leyyo/newsql-mono', () => {
  const CASES: [string, string, string, string][] = [
    ['cockroachdb', 'cockroachdb', 'connect', 'select "id" from "users" where "id" = $1'],
    ['yugabytedb', 'pg', 'connect', 'select "id" from "users" where "id" = $1'],
    ['tidb', 'mysql2', 'getConnection', 'select `id` from `users` where `id` = ?'],
  ];

  it('[2.4.1] each tech gets its knex client and its placeholders', async () => {
    for (const [tech, client, , sql] of CASES) {
      const db = RecordingDatabase.create(tech, tech).sql(FILE).attach();
      const kx = SqlKnex.create(tech).database(db).attach();
      new SqlKnexHost().resolve();
      await db.connect();
      const config = (kx.native.client as { config: Knex.Config }).config;
      expect([tech, config.client]).toEqual([tech, client]);
      await kx.execute(kx.native('users').select('id').where({ id: 1 }));
      expect(db.native.calls).toEqual([{ sql, params: [1] }]);
    }
  });

  it("[2.4.2] knex runs on the connection's own pool", async () => {
    for (const [tech, , method] of CASES) {
      const db = PoolDatabase.create(tech, tech).sql(FILE).attach();
      const kx = SqlKnex.create(tech).database(db).attach();
      new SqlKnexHost().resolve();
      await db.connect();
      await expect(kx.native.raw('select 1')).rejects.toThrow();
      expect([tech, db.native.asked]).toEqual([tech, [method]]);
    }
  });
});

/** The options of `.sql(...)` from a connection URL. */
function optionsOf(value: string): SqlServerOptions {
  const parsed = new URL(value);
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { port: Number(parsed.port) }),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

/** A server the live tests run on, when its URL is set. */
interface LiveServer {
  readonly id: string;
  readonly title: string;
  readonly url: string | undefined;
  readonly attach: (options: SqlServerOptions) => Promise<SqlDatabase>;
}

const SERVERS: readonly LiveServer[] = [
  {
    id: '3.1',
    title: 'PostgreSQL',
    url: process.env['POSTGRES_URL'],
    attach: async (o) =>
      (await import('@leyyo/sql-postgres')).PostgresDatabase.create().sql(o).attach(),
  },
  {
    id: '3.2',
    title: 'MySQL',
    url: process.env['MYSQL_URL'],
    attach: async (o) => (await import('@leyyo/sql-mysql')).MysqlDatabase.create().sql(o).attach(),
  },
  {
    id: '3.3',
    title: 'Oracle',
    url: process.env['ORACLE_URL'],
    attach: async (o) =>
      (await import('@leyyo/sql-oracle')).OracleDatabase.create().sql(o).attach(),
  },
];

for (const server of SERVERS) {
  describe.skipIf(server.url === undefined)(
    `[${server.id}] knex on the pool of ${server.title}`,
    () => {
      it(`[${server.id}.1] awaits queries and transactions on the connection pool`, async () => {
        const db = await server.attach(optionsOf(server.url ?? ''));
        const kx = SqlKnex.create().database(db).attach();
        new SqlKnexHost().resolve();
        await db.connect();
        const k = kx.native;
        const table = `leyyo_knex_${String(process.pid)}`;
        await k.schema.createTable(table, (t) => {
          t.integer('id').primary();
          t.string('name');
        });
        try {
          await k.transaction(async (tx) => {
            await tx(table).insert([
              { id: 1, name: 'one' },
              { id: 2, name: 'two' },
            ]);
          });
          const rows = await k(table).select('id', 'name').orderBy('id');
          expect(rows.map((r: { id: unknown; name: unknown }) => [Number(r.id), r.name])).toEqual([
            [1, 'one'],
            [2, 'two'],
          ]);
          const updated = await kx.execute(k(table).where({ id: 2 }).update({ name: 'second' }));
          expect(updated.affected).toBe(1);
        } finally {
          await k.schema.dropTable(table);
        }
      });
    },
  );
}
