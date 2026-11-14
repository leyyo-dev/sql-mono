import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  config,
  DeveloperError,
  Injectable,
  logger,
  packageGuard,
  type ConfigSource,
} from '@leyyo/core';
import {
  SqlBase,
  SqlDuplicateError,
  SqlRaisedError,
  SqlSetup,
  sqls,
  type SqlFileOptions,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
} from '@leyyo/sql';
import type { SqlKnexSetup } from '@leyyo/sql-knex';
import {
  InjectKnex,
  knexes,
  SqlKnex,
  SqlKnexHost,
  sqlKnexTypes,
  type SqlKnexType,
} from '@leyyo/sql-knex';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import type { Knex } from 'knex';
import { attachHere, createHere } from './fixtures/attacher.ts';

// The types the tests register, as a package registers its own.
declare module '@leyyo/sql-knex' {
  interface SqlKnexTypes {
    'test-mssql': SqlFileOptions;
    'test-sqlite': SqlFileOptions;
    'test-cockroachdb': SqlFileOptions;
    'test-yugabytedb': SqlFileOptions;
    'test-tidb': SqlFileOptions;
    'test-pool-cockroachdb': SqlFileOptions;
    'test-pool-yugabytedb': SqlFileOptions;
    'test-pool-tidb': SqlFileOptions;
    'test-missing': SqlFileOptions;
  }
}

/** The key of a developer error, or `undefined` for anything else. */
async function codeOf(call: () => unknown): Promise<string | undefined> {
  try {
    await call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** A config source of fixed values. */
const env = (values: Record<string, string>): ConfigSource => ({
  name: 'env',
  keys: () => Object.keys(values),
  get: (key) => values[key],
});

/** A connection that records what it is given; its `tech` is the driver it stands for. */
class RecordingDatabase extends SqlBase<
  { calls: { sql: string; params?: SqlParams }[] },
  SqlFileOptions
> {
  static create(tech: string, name?: string): SqlSetup<RecordingDatabase, SqlFileOptions> {
    return new SqlSetup<RecordingDatabase, SqlFileOptions>(
      name,
      (s, n) => new RecordingDatabase(tech, n, s),
      undefined,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: SqlSettings<SqlFileOptions, SqlFileOptions>,
  ) {
    super(tech, name, settings);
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

/** A native pool that records each connection knex asks for and refuses it. */
interface FakePool {
  readonly asked: string[];
  connect(): Promise<never>;
  getConnection(callback: (e: unknown) => void): void;
}

/** A connection whose `native` stands for the pool of a pg or mysql2 driver. */
class PoolDatabase extends SqlBase<FakePool, SqlFileOptions> {
  static create(tech: string, name?: string): SqlSetup<PoolDatabase, SqlFileOptions> {
    return new SqlSetup<PoolDatabase, SqlFileOptions>(
      name,
      (s, n) => new PoolDatabase(tech, n, s),
      undefined,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: SqlSettings<SqlFileOptions, SqlFileOptions>,
  ) {
    super(tech, name, settings);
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

/** Registers a test type whose driver is one of the classes above. */
function register(
  type: string,
  client: string,
  isPooled: boolean,
  cls: typeof RecordingDatabase | typeof PoolDatabase,
  tech: string,
): void {
  sqlKnexTypes.register(type, {
    client,
    isPooled,
    config: 'sql.test.none',
    packageName: '@test/driver',
    load: () => Promise.resolve({ create: (name: string) => cls.create(tech, name) }),
  });
}

register('test-mssql', 'mssql', false, RecordingDatabase, 'mssql');
register('test-sqlite', 'better-sqlite3', false, RecordingDatabase, 'sqlite');
register('test-cockroachdb', 'cockroachdb', true, RecordingDatabase, 'cockroachdb');
register('test-yugabytedb', 'pg', true, RecordingDatabase, 'yugabytedb');
register('test-tidb', 'mysql2', true, RecordingDatabase, 'tidb');
register('test-pool-cockroachdb', 'cockroachdb', true, PoolDatabase, 'cockroachdb');
register('test-pool-yugabytedb', 'pg', true, PoolDatabase, 'yugabytedb');
register('test-pool-tidb', 'mysql2', true, PoolDatabase, 'tidb');
sqlKnexTypes.register('test-missing', {
  client: 'pg',
  isPooled: true,
  config: 'sql.test.none',
  packageName: '@test/missing',
  load: () => Promise.reject(new Error("Cannot find package '@test/missing'")),
});

const FILE: SqlFileOptions = { file: ':memory:' };

afterEach(async () => {
  await new SqlKnexHost().close();
  await Promise.allSettled(sqls.list().map((d) => d.close()));
  sqls.$testReset();
  knexes.$testReset();
  config.$testReset();
});

describe('[2.1] setup and the pool', () => {
  it('[2.1.1] opens a connection of the type, or shares an attached one with its parameters', async () => {
    const own = SqlKnex.create('own')
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach();
    const main = SqlSqlite.create().configure(FILE).attach();
    const shared = SqlKnex.create().configure('sqlite', FILE).attach();
    expect(await codeOf(() => own.database)).toBe('leyyo.sql.knex.not-resolved');
    await new SqlKnexHost().resolve();
    expect([own.isOwned, shared.isOwned]).toEqual([true, false]);
    expect(shared.database).toBe(main);
    expect(own.database).not.toBe(main);
    expect(sqls.list()).toEqual([main]);
    expect(own.database.isConnected).toBe(true);
    expect(knexes.list()).toEqual([own, shared]);
  });

  it('[2.1.2] an unknown type stops the setup; a driver that is not installed stops the start', async () => {
    expect(await codeOf(() => SqlKnex.create().configure('nothing' as SqlKnexType, FILE))).toBe(
      'leyyo.sql.knex.unknown-type',
    );
    // The refused setup was never attached; forget it.
    knexes.$testReset();
    SqlKnex.create().configure('test-missing', FILE).attach();
    expect(await codeOf(() => new SqlKnexHost().resolve())).toBe('leyyo.sql.knex.missing-driver');
  });

  it('[2.1.3] .configure() is required and called once; a setup is attached once', async () => {
    expect(await codeOf(() => SqlKnex.create('a').attach())).toBe('leyyo.sql.knex.missing-options');
    expect(
      await codeOf(() => SqlKnex.create('b').configure('sqlite', FILE).configure('sqlite', FILE)),
    ).toBe('leyyo.sql.knex.repeated-option');
    const setup = SqlKnex.create('c').configure('sqlite', FILE);
    setup.attach();
    expect(await codeOf(() => setup.attach())).toBe('leyyo.sql.knex.attached');
    expect(await codeOf(() => SqlKnex.create('c').configure('sqlite', FILE).attach())).toBe(
      'leyyo.sql.knex.duplicate-name',
    );
  });

  it('[2.1.4] a setup left without attach() and its options stops the start', async () => {
    SqlKnex.create('lost');
    expect(await codeOf(() => new SqlKnexHost().resolve())).toBe('leyyo.sql.knex.missing-options');
  });

  it('[2.1.5] injects a knex by its name, `main` without one', () => {
    @Injectable()
    class ReportService {
      @InjectKnex() accessor main!: SqlKnex;
      @InjectKnex('reports') accessor reports!: SqlKnex;
    }
    const service = new ReportService();
    const main = SqlKnex.create().configure('sqlite', FILE).attach();
    const reports = SqlKnex.create('reports').configure('sqlite', FILE).attach();
    expect(main.name).toBe('main');
    expect(service.main).toBe(main);
    expect(service.reports).toBe(reports);
  });

  it("[2.1.6] without options it reads the driver's config under its own name", async () => {
    const reports = SqlKnex.create('reports').configure('sqlite').attach();
    config.load({ sources: [env({ SQL_SQLITE_REPORTS_FILE: ':memory:' })] });
    await new SqlKnexHost().resolve();
    expect(reports.isOwned).toBe(true);
    const result = await reports.execute(reports.native.raw('select 1 as one'));
    expect(result.rows).toEqual([{ one: 1 }]);
  });

  it('[2.1.7] two attached connections with its parameters stop the start', async () => {
    SqlSqlite.create('one').configure(FILE).attach();
    SqlSqlite.create('two').configure(FILE).attach();
    SqlKnex.create().configure('sqlite', FILE).attach();
    expect(await codeOf(() => new SqlKnexHost().resolve())).toBe('leyyo.sql.ambiguous-share');
  });

  it('[2.1.8] a connection of its own has a name of its own, never an attached one', async () => {
    const main = SqlSqlite.create().configure(FILE).attach();
    const own = SqlKnex.create()
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach();
    await new SqlKnexHost().resolve();
    expect(own.isOwned).toBe(true);
    expect(own.database.name).toBe('knex-main');
    expect(main.name).toBe('main');
  });

  it('[2.1.9] a connection that fails to close is logged; the others still close', async () => {
    const one = SqlKnex.create('one').configure('sqlite', FILE).attach();
    const two = SqlKnex.create('two').configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const broken = new SqlRaisedError({ database: 'knex-one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const error = vi.fn();
    vi.spyOn(logger, 'named').mockReturnValue({ error } as unknown as ReturnType<
      typeof logger.named
    >);
    try {
      await new SqlKnexHost().close();
    } finally {
      vi.restoreAllMocks();
    }
    expect(two.database.isConnected).toBe(false);
    expect(error).toHaveBeenCalledWith('A connection of a knex failed to close', broken, {
      knex: 'one',
    });
    await one.database.close();
  });
});

describe('[2.2] execute on SQLite', () => {
  it('[2.2.1] runs queries and schema changes through the connection', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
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
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    await kx.execute(kx.native.raw('CREATE TABLE t (id INTEGER PRIMARY KEY)'));
    await kx.execute(kx.native('t').insert({ id: 1 }));
    await expect(kx.execute(kx.native('t').insert({ id: 1 }))).rejects.toThrow(SqlDuplicateError);
  });
});

describe('[2.3] placeholders of each type', () => {
  it('[2.3.1] a query reaches the connection in its own placeholders', async () => {
    const cases: [SqlKnexType, string][] = [
      ['test-mssql', 'select [id] from [users] where [id] = @p0 and [name] = @p1'],
      ['test-sqlite', 'select `id` from `users` where `id` = ? and `name` = ?'],
    ];
    for (const [type, sql] of cases) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      await kx.execute(kx.native('users').select('id').where({ id: 1, name: 'a' }));
      const native = kx.database.native as { calls: unknown[] };
      expect(native.calls).toEqual([{ sql, params: [1, 'a'] }]);
    }
  });

  it('[2.3.2] the client of .native() wins over the type', async () => {
    const kx = SqlKnex.create().configure('test-sqlite', FILE).native({ client: 'pg' }).attach();
    await new SqlKnexHost().resolve();
    const knexConfig = (kx.native.client as { config: Knex.Config }).config;
    expect(knexConfig.client).toBe('pg');
  });
});

describe('[2.4] types of leyyo/newsql-mono, registered by their packages', () => {
  const CASES: [SqlKnexType, SqlKnexType, string, string, string][] = [
    [
      'test-cockroachdb',
      'test-pool-cockroachdb',
      'cockroachdb',
      'connect',
      'select "id" from "users" where "id" = $1',
    ],
    [
      'test-yugabytedb',
      'test-pool-yugabytedb',
      'pg',
      'connect',
      'select "id" from "users" where "id" = $1',
    ],
    [
      'test-tidb',
      'test-pool-tidb',
      'mysql2',
      'getConnection',
      'select `id` from `users` where `id` = ?',
    ],
  ];

  it('[2.4.1] each type gets its knex client and its placeholders', async () => {
    for (const [type, , client, , sql] of CASES) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      const knexConfig = (kx.native.client as { config: Knex.Config }).config;
      expect([type, knexConfig.client]).toEqual([type, client]);
      await kx.execute(kx.native('users').select('id').where({ id: 1 }));
      const native = kx.database.native as { calls: unknown[] };
      expect(native.calls).toEqual([{ sql, params: [1] }]);
    }
  });

  it("[2.4.2] knex runs on the connection's own pool", async () => {
    for (const [, type, , method] of CASES) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      await expect(kx.native.raw('select 1')).rejects.toThrow();
      expect([type, (kx.database.native as FakePool).asked]).toEqual([type, [method]]);
    }
  });
});

/** A server the live tests run on, through its driver's config, when its host is set. */
interface LiveServer {
  readonly id: string;
  readonly title: string;
  readonly type: 'postgres' | 'mysql' | 'oracle' | 'mssql' | 'sqlite';
  readonly isSet: boolean;
  /** The options of `.configure(...)`; without them the driver's config is read. */
  readonly options?: SqlFileOptions;
}

// The live tests read the keys of each driver's config (SQL_POSTGRES_*, ...), kept from the start:
// loading the config takes the secrets out of process.env, and every test loads it again.
const LIVE_ENV = Object.fromEntries(
  Object.entries(process.env).filter((i): i is [string, string] => i[1] !== undefined),
);
const SERVERS: readonly LiveServer[] = [
  {
    id: '3.1',
    title: 'PostgreSQL',
    type: 'postgres',
    isSet: process.env['SQL_POSTGRES_HOST'] !== undefined || process.env['PGHOST'] !== undefined,
  },
  { id: '3.2', title: 'MySQL', type: 'mysql', isSet: process.env['SQL_MYSQL_HOST'] !== undefined },
  {
    id: '3.3',
    title: 'Oracle',
    type: 'oracle',
    isSet:
      process.env['SQL_ORACLE_HOST'] !== undefined ||
      process.env['SQL_ORACLE_CONNECT_STRING'] !== undefined,
  },
  { id: '3.4', title: 'MSSQL', type: 'mssql', isSet: process.env['SQL_MSSQL_HOST'] !== undefined },
  // SQLite runs in memory, so it always runs.
  { id: '3.5', title: 'SQLite', type: 'sqlite', isSet: true, options: FILE },
];

/** A setup of the server's type, with its options when it has them. */
const setupOf = (server: LiveServer, name?: string): SqlKnexSetup =>
  server.options === undefined
    ? SqlKnex.create(name).configure(server.type)
    : SqlKnex.create(name).configure(server.type, server.options);

for (const server of SERVERS) {
  describe.skipIf(!server.isSet)(`[${server.id}] knex on the pool of ${server.title}`, () => {
    // afterEach forgets the config, so every test loads it again.
    beforeEach(() => {
      config.load({ sources: [env(LIVE_ENV)] });
    });

    it(`[${server.id}.1] awaits queries and transactions on the connection pool`, async () => {
      const kx = setupOf(server).attach();
      await new SqlKnexHost().resolve();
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

    it(`[${server.id}.2] a failed transaction rolls back; a stream reads the rows (not on PostgreSQL)`, async () => {
      const kx = setupOf(server).attach();
      await new SqlKnexHost().resolve();
      const k = kx.native;
      const table = `leyyo_knex_tx_${String(process.pid)}`;
      await k.schema.createTable(table, (t) => {
        t.integer('id').primary();
      });
      try {
        await k(table).insert({ id: 1 });
        const failed = await k
          .transaction(async (tx) => {
            await tx(table).insert({ id: 2 });
            await tx(table).insert({ id: 1 });
          })
          .catch((e: unknown) => e);
        expect(kx.database.mapError(failed)).toBeInstanceOf(SqlDuplicateError);
        // Knex streams on PostgreSQL only with pg-query-stream, which the package does not install.
        const query = k(table).select('id').orderBy('id');
        const rows: unknown[] = [];
        if (server.type === 'postgres') {
          rows.push(...((await query) as unknown[]));
        } else {
          for await (const row of query.stream()) {
            rows.push(row);
          }
        }
        expect(rows.map((r) => Number((r as { id: unknown }).id))).toEqual([1]);
      } finally {
        await k.schema.dropTable(table);
      }
    });
  });
}

describe('[2.5] configure and named', () => {
  it('[2.5.1] the static configure and named start a setup that is attached at the start', async () => {
    SqlKnex.configure('sqlite', { file: ':memory:' });
    SqlKnex.named('cache').configure('sqlite', { file: ':memory:' });
    await new SqlKnexHost().resolve();
    expect(knexes.list().map((i) => i.name)).toEqual(['main', 'cache']);
  });
});

describe('[2.6] await on SQLite', () => {
  it('[2.6.1] a knex transaction holds the connection; its statements wait for it', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const k = kx.native;
    await k.schema.createTable('t', (t) => {
      t.integer('id').primary();
      t.string('name');
    });
    let outside: Promise<unknown> | undefined;
    const failed = await k
      .transaction(async (tx) => {
        await tx('t').insert({ id: 1, name: 'one' });
        outside = kx.database.execute('INSERT INTO t (id, name) VALUES (2, ?)', ['two']);
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new SqlRaisedError('stop');
      })
      .catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(SqlRaisedError);
    await outside;
    expect(await k('t').select('id', 'name')).toEqual([{ id: 2, name: 'two' }]);
  });

  it('[2.6.2] inserts give the row id, updates the changes; dates and booleans are numbers', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const k = kx.native;
    await k.schema.createTable('t', (t) => {
      t.increments('id');
      t.boolean('active');
      t.dateTime('at');
      t.string('note');
    });
    const at = new Date(1_700_000_000_000);
    expect(await k('t').insert({ active: true, at })).toEqual([1]);
    expect(await k('t').insert({ active: false, at }, ['id'])).toEqual([{ id: 2 }]);
    expect(await k('t').where({ id: 2 }).update({ note: 'two' })).toBe(1);
    expect(await k('t').select('active', 'at', 'note').orderBy('id')).toEqual([
      { active: 1, at: at.valueOf(), note: null },
      { active: 0, at: at.valueOf(), note: 'two' },
    ]);
    expect(await k('t').del()).toBe(2);
  });
});

describe('[2.7] only the application attaches (prv.6.5, prv.6.6)', () => {
  afterEach(() => {
    packageGuard.$testReset('@test/knex-attacher');
  });

  it('[2.7.1] a knex created or attached by the code of another package is refused; the application may', () => {
    packageGuard.register(
      '@test/knex-attacher',
      new URL('./fixtures/attacher.ts', import.meta.url).href,
    );
    expect(() => createHere('from-lib')).toThrow(
      expect.objectContaining({ code: 'leyyo.core.pool.attach-from-package' }),
    );
    knexes.$testReset();
    expect(() => attachHere(SqlKnex.create('lent').configure('sqlite', FILE))).toThrow(
      expect.objectContaining({ code: 'leyyo.core.pool.attach-from-package' }),
    );
    knexes.$testReset();
    expect(SqlKnex.create('own').configure('sqlite', FILE).attach().name).toBe('own');
  });
});
