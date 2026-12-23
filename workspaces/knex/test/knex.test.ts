import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  config,
  connections,
  Injectable,
  logger,
  OnBootstrap,
  packageGuard,
  Logger,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlBase,
  SqlDuplicateError,
  SqlTimeoutError,
  SqlRaisedError,
  SqlHost,
  SqlUnavailableError,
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
import { vitestKit } from '@leyyo/test/vitest';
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
    'test-bounded-mysql': BoundedOptions;
    'test-bounded-oracle': BoundedOptions;
  }
}

/** The options of a connection over `BoundedPool`: the time limits of a server driver. */
interface BoundedOptions extends SqlFileOptions {
  readonly pool?: { readonly acquireTimeoutMs?: number };
  readonly statementTimeoutMs?: number;
}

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
  vi.restoreAllMocks();
  await new SqlKnexHost().close();
  await Promise.allSettled(sqls.list().map((d) => d.close()));
  sqls.$testReset();
  knexes.$testReset();
  config.$testReset();
});

describe('setup and the pool', () => {
  test('[sql-t107] opens a connection of the type, or shares an attached one with its parameters', async () => {
    const own = SqlKnex.create('own')
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach();
    const main = SqlSqlite.create().configure(FILE).attach();
    const shared = SqlKnex.create().configure('sqlite', FILE).attach();
    assert.equal(await testTool.rejectionCodeOf(() => own.database), 'leyyo.sql.knex.not-resolved');
    await new SqlKnexHost().resolve();
    testMatch.same([own.isOwned, shared.isOwned], [true, false]);
    assert.equal(shared.database, main);
    assert.notEqual(own.database, main);
    testMatch.same(sqls.list(), [main]);
    assert.equal(own.database.isConnected, true);
    testMatch.same(knexes.list(), [own, shared]);
  });

  test('[sql-t108] an unknown type stops the setup; a driver that is not installed stops the start', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(() =>
        SqlKnex.create().configure('nothing' as SqlKnexType, FILE),
      ),
      'leyyo.sql.knex.unknown-type',
    );
    // The refused setup was never attached; forget it.
    knexes.$testReset();
    SqlKnex.create().configure('test-missing', FILE).attach();
    assert.equal(
      await testTool.rejectionCodeOf(() => new SqlKnexHost().resolve()),
      'leyyo.sql.knex.missing-driver',
    );
  });

  test('[sql-t109] .configure() is required and called once; a setup is attached once', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(() => SqlKnex.create('a').attach()),
      'leyyo.sql.knex.missing-options',
    );
    assert.equal(
      await testTool.rejectionCodeOf(() =>
        SqlKnex.create('b').configure('sqlite', FILE).configure('sqlite', FILE),
      ),
      'leyyo.core.setup.repeated-option',
    );
    const setup = SqlKnex.create('c').configure('sqlite', FILE);
    setup.attach();
    assert.equal(await testTool.rejectionCodeOf(() => setup.attach()), 'leyyo.core.setup.attached');
    assert.equal(
      await testTool.rejectionCodeOf(() => SqlKnex.create('c').configure('sqlite', FILE).attach()),
      'leyyo.sql.knex.duplicate-name',
    );
  });

  test('[sql-t110] a setup left without attach() and its options stops the start', async () => {
    SqlKnex.create('lost');
    assert.equal(
      await testTool.rejectionCodeOf(() => new SqlKnexHost().resolve()),
      'leyyo.sql.knex.missing-options',
    );
  });

  test('[sql-t111] injects a knex by its name, `main` without one', () => {
    @Injectable()
    class ReportService {
      @InjectKnex()
      accessor main!: SqlKnex;
      @InjectKnex('reports')
      accessor reports!: SqlKnex;
    }
    const service = new ReportService();
    const main = SqlKnex.create().configure('sqlite', FILE).attach();
    const reports = SqlKnex.create('reports').configure('sqlite', FILE).attach();
    assert.equal(main.name, 'main');
    assert.equal(service.main, main);
    assert.equal(service.reports, reports);
  });

  test("[sql-t112] without options it reads the driver's config under its own name", async () => {
    const reports = SqlKnex.create('reports').configure('sqlite').attach();
    config.load({ sources: [testTool.source({ SQL_SQLITE_REPORTS_FILE: ':memory:' }, 'env')] });
    await new SqlKnexHost().resolve();
    assert.equal(reports.isOwned, true);
    const result = await reports.execute(reports.native.raw('select 1 as one'));
    testMatch.same(result.rows, [{ one: 1 }]);
  });

  test('[sql-t113] two attached connections with its parameters stop the start', async () => {
    SqlSqlite.create('one').configure(FILE).attach();
    SqlSqlite.create('two').configure(FILE).attach();
    SqlKnex.create().configure('sqlite', FILE).attach();
    assert.equal(
      await testTool.rejectionCodeOf(() => new SqlKnexHost().resolve()),
      'leyyo.sql.ambiguous-share',
    );
  });

  test('[sql-t114] a connection of its own has a name of its own, never an attached one', async () => {
    const main = SqlSqlite.create().configure(FILE).attach();
    const own = SqlKnex.create()
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach();
    await new SqlKnexHost().resolve();
    assert.equal(own.isOwned, true);
    assert.equal(own.database.name, 'knex-main');
    assert.equal(main.name, 'main');
  });

  test('[sql-t115] a connection that fails to close is logged; the others still close', async () => {
    const one = SqlKnex.create('one').configure('sqlite', FILE).attach();
    const two = SqlKnex.create('two').configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const broken = new SqlRaisedError({ connection: 'knex-one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      await new SqlKnexHost().close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.database.isConnected, false);
    testMatch.same(
      warn.mock.calls,
      testMatch.someOf([
        [
          'A connection of a layer failed to close',
          broken,
          {
            layer: 'knex',
            knex: 'one',
          },
        ],
      ]),
    );
    await one.database.close();
  });
});

describe('execute on SQLite', () => {
  test('[sql-t116] runs queries and schema changes through the connection', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const k = kx.native;
    await kx.execute(
      k.schema.createTable('users', (t) => {
        t.integer('id').primary();
        t.string('name').notNullable().unique();
      }),
    );
    assert.equal((await kx.execute(k('users').insert({ id: 1, name: 'one' }))).affected, 1);
    assert.equal((await kx.execute(k('users').insert({ id: 2, name: 'two' }))).affected, 1);
    const result = await kx.execute<{ id: number; name: string }>(
      k('users').select('id', 'name').where('id', '>', 1),
    );
    testMatch.same(result.rows, [{ id: 2, name: 'two' }]);
  });

  test('[sql-t117] errors are the error classes of the connection', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    await kx.execute(kx.native.raw('CREATE TABLE t (id INTEGER PRIMARY KEY)'));
    await kx.execute(kx.native('t').insert({ id: 1 }));
    await assert.rejects(kx.execute(kx.native('t').insert({ id: 1 })), SqlDuplicateError);
  });
});

describe('placeholders of each type', () => {
  test('[sql-t118] a query reaches the connection in its own placeholders', async () => {
    const cases: [SqlKnexType, string][] = [
      ['test-mssql', 'select [id] from [users] where [id] = @p0 and [name] = @p1'],
      ['test-sqlite', 'select `id` from `users` where `id` = ? and `name` = ?'],
    ];
    for (const [type, sql] of cases) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      await kx.execute(kx.native('users').select('id').where({ id: 1, name: 'a' }));
      const native = kx.database.native as { calls: unknown[] };
      testMatch.same(native.calls, [{ sql, params: [1, 'a'] }]);
    }
  });

  test('[sql-t119] the client of .native() wins over the type', async () => {
    const kx = SqlKnex.create().configure('test-sqlite', FILE).native({ client: 'pg' }).attach();
    await new SqlKnexHost().resolve();
    const knexConfig = (kx.native.client as { config: Knex.Config }).config;
    assert.equal(knexConfig.client, 'pg');
  });
});

describe('types of leyyo/newsql-mono, registered by their packages', () => {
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

  test('[sql-t120] each type gets its knex client and its placeholders', async () => {
    for (const [type, , client, , sql] of CASES) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      const knexConfig = (kx.native.client as { config: Knex.Config }).config;
      testMatch.same([type, knexConfig.client], [type, client]);
      await kx.execute(kx.native('users').select('id').where({ id: 1 }));
      const native = kx.database.native as { calls: unknown[] };
      testMatch.same(native.calls, [{ sql, params: [1] }]);
    }
  });

  test("[sql-t121] knex runs on the connection's own pool", async () => {
    for (const [, type, , method] of CASES) {
      const kx = SqlKnex.create(type).configure(type, FILE).attach();
      await new SqlKnexHost().resolve();
      await assert.rejects(kx.native.raw('select 1'));
      testMatch.same([type, (kx.database.native as FakePool).asked], [type, [method]]);
    }
  });
});

/** A server the live tests run on, through its driver's config, when its host is set. */
interface LiveServer {
  readonly id: string;
  readonly title: string;
  readonly type: 'postgres' | 'mysql' | 'oracle' | 'mssql' | 'sqlite';
  readonly isSet: boolean;
  /** The real server and its version, as the record of a real run names it; none in memory. */
  readonly target?: string;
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
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    type: 'postgres',
    isSet:
      testTool.envOf('SQL_POSTGRES')['host'] !== undefined ||
      testTool.envOf('PG')['host'] !== undefined,
  },
  {
    id: '3.2',
    title: 'MySQL',
    target: 'MySQL 8.4 (mysql:8.4)',
    type: 'mysql',
    isSet: testTool.envOf('SQL_MYSQL')['host'] !== undefined,
  },
  {
    id: '3.3',
    title: 'Oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    type: 'oracle',
    isSet:
      testTool.envOf('SQL_ORACLE')['host'] !== undefined ||
      testTool.envOf('SQL_ORACLE')['connectString'] !== undefined,
  },
  {
    id: '3.4',
    title: 'MSSQL',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    type: 'mssql',
    isSet: testTool.envOf('SQL_MSSQL')['host'] !== undefined,
  },
  // SQLite runs in memory, so it always runs.
  { id: '3.5', title: 'SQLite', type: 'sqlite', isSet: true, options: FILE },
];

/** A setup of the server's type, with its options when it has them. */
const setupOf = (server: LiveServer, name?: string): SqlKnexSetup =>
  server.options === undefined
    ? SqlKnex.create(name).configure(server.type)
    : SqlKnex.create(name).configure(server.type, server.options);

for (const server of SERVERS) {
  describe.skipIf(!server.isSet)(`knex on the pool of ${server.title}`, () => {
    if (server.target !== undefined) {
      vitestKit.useRealRun({
        package: '@leyyo/sql-knex',
        target: server.target,
        kind: 'container',
      });
    }
    // afterEach forgets the config, so every test loads it again; from a copy, since the load
    // takes the secrets out of the values it is given too.
    beforeEach(() => {
      config.load({ sources: [testTool.source({ ...LIVE_ENV }, 'env')] });
    });

    test(`[sql-t122] awaits queries and transactions on the connection pool`, async () => {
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
        testMatch.same(
          rows.map((r: { id: unknown; name: unknown }) => [Number(r.id), r.name]),
          [
            [1, 'one'],
            [2, 'two'],
          ],
        );
        const updated = await kx.execute(k(table).where({ id: 2 }).update({ name: 'second' }));
        assert.equal(updated.affected, 1);
      } finally {
        await k.schema.dropTable(table);
      }
    });

    test(`[sql-t123] a failed transaction rolls back; a stream reads the rows (not on PostgreSQL)`, async () => {
      const kx = setupOf(server).attach();
      await new SqlKnexHost().resolve();
      const k = kx.native;
      const table = `leyyo_knex_tx_${String(process.pid)}`;
      await k.schema.createTable(table, (t) => {
        t.integer('id').primary();
      });
      try {
        await k(table).insert({ id: 1 });
        const failed = await testTool.rejectionOf(
          k.transaction(async (tx) => {
            await tx(table).insert({ id: 2 });
            await tx(table).insert({ id: 1 });
          }),
        );
        assert.ok(kx.database.mapError(failed) instanceof SqlDuplicateError);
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
        testMatch.same(
          rows.map((r) => Number((r as { id: unknown }).id)),
          [1],
        );
      } finally {
        await k.schema.dropTable(table);
      }
    });
  });
}

describe('configure and named', () => {
  test('[sql-t124] the static configure and named start a setup that is attached at the start', async () => {
    SqlKnex.configure('sqlite', { file: ':memory:' });
    SqlKnex.named('cache').configure('sqlite', { file: ':memory:' });
    await new SqlKnexHost().resolve();
    testMatch.same(
      knexes.list().map((i) => i.name),
      ['main', 'cache'],
    );
  });
});

describe('await on SQLite', () => {
  test('[sql-t125] a knex transaction holds the connection; its statements wait for it', async () => {
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    await new SqlKnexHost().resolve();
    const k = kx.native;
    await k.schema.createTable('t', (t) => {
      t.integer('id').primary();
      t.string('name');
    });
    let outside: Promise<unknown> | undefined;
    const failed = await testTool.rejectionOf(
      k.transaction(async (tx) => {
        await tx('t').insert({ id: 1, name: 'one' });
        outside = kx.database.execute('INSERT INTO t (id, name) VALUES (2, ?)', ['two']);
        await testTool.settle(10);
        throw new SqlRaisedError('stop');
      }),
    );
    assert.ok(failed instanceof SqlRaisedError);
    await outside;
    testMatch.same(await k('t').select('id', 'name'), [{ id: 2, name: 'two' }]);
  });

  test('[sql-t347] knex never closes a shared connection: destroying it and its shutdown leave it open', async () => {
    const database = SqlSqlite.create().configure(FILE).attach();
    await database.connect();
    try {
      const kx = SqlKnex.create().configure('sqlite', FILE).attach();
      const host = new SqlKnexHost();
      await host.resolve();
      assert.equal(kx.isOwned, false);
      await kx.native.raw('select 1');
      await kx.native.destroy();
      await host.close();
      assert.equal(database.isConnected, true);
      await assert.doesNotReject(database.ping());
    } finally {
      await database.close();
    }
  });

  test.each(['native', 'adapter'] as const)(
    '[sql-t369] %s Knex shutdown rejects a queued SQLite write and leaves the shared queue usable',
    async (kind) => {
      const database = SqlSqlite.create().configure(FILE).attach();
      await database.connect();
      await database.execute('CREATE TABLE close_test (id INTEGER PRIMARY KEY)');
      const kx = SqlKnex.create().configure('sqlite', FILE).attach();
      await new SqlKnexHost().resolve();
      const native = kx.native;
      const lease = await database.lease();
      const leasing = vi.spyOn(SqlSqlite.prototype, 'lease');
      const queued = native.raw('INSERT INTO close_test VALUES (1)').then(
        () => 'written',
        (error: unknown) => error,
      );
      try {
        // The write waits in the connection's queue, behind the lease, before knex is destroyed.
        await vi.waitFor(() => {
          assert.equal(leasing.mock.calls.length, 1);
        });
        if (kind === 'native') {
          await native.destroy();
        } else {
          await kx.close();
        }
        lease.release();
        assert.ok((await queued) instanceof SqlUnavailableError);
        await database.execute('INSERT INTO close_test VALUES (2)');
        const { rows } = await database.execute<{ id: number }>('SELECT id FROM close_test');
        assert.deepEqual(
          rows.map((row) => row.id),
          [2],
        );
      } finally {
        lease.release();
        await queued;
        await database.close();
      }
    },
  );

  test('[sql-t345] applications take knex from the /sdk entry: it is the library itself', async () => {
    const { knex } = await import('@leyyo/sql-knex/sdk');
    const library = await import('knex');
    assert.equal(knex, library.default);
    assert.equal('knex' in (await import('@leyyo/sql-knex')), false, 'not in the main entry');
  });

  test('[sql-t370] Knex close lets an active transaction roll back and return its lease', async () => {
    const options = { ...FILE, acquireTimeoutMs: 200 };
    const database = SqlSqlite.create().configure(options).attach();
    await database.connect();
    await database.execute('CREATE TABLE close_test (id INTEGER PRIMARY KEY)');
    const kx = SqlKnex.create().configure('sqlite', options).attach();
    await new SqlKnexHost().resolve();
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const transaction = kx.native.transaction(async (trx) => {
      await trx('close_test').insert({ id: 1 });
      started.resolve(undefined);
      await gate.promise;
      throw new Error('roll back');
    });
    const rolledBack = assert.rejects(transaction, /roll back/);
    try {
      await started.promise;
      await kx.close();
      gate.resolve(undefined);
      await rolledBack;
      await database.execute('INSERT INTO close_test VALUES (2)');
      const { rows } = await database.execute<{ id: number }>('SELECT id FROM close_test');
      assert.deepEqual(
        rows.map((row) => row.id),
        [2],
      );
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled([rolledBack]);
      await database.close();
    }
  });

  test('[sql-t126] inserts give the row id, updates the changes; dates and booleans are numbers', async () => {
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
    testMatch.same(await k('t').insert({ active: true, at }), [1]);
    testMatch.same(await k('t').insert({ active: false, at }, ['id']), [{ id: 2 }]);
    assert.equal(await k('t').where({ id: 2 }).update({ note: 'two' }), 1);
    testMatch.same(await k('t').select('active', 'at', 'note').orderBy('id'), [
      { active: 1, at: at.valueOf(), note: null },
      { active: 0, at: at.valueOf(), note: 'two' },
    ]);
    assert.equal(await k('t').del(), 2);
  });
});

describe('only the application attaches (prv.6.5, prv.6.6)', () => {
  afterEach(() => {
    packageGuard.$testReset('@test/knex-attacher');
  });

  test('[sql-t127] a knex created or attached by the code of another package is refused; the application may', () => {
    packageGuard.register(
      '@test/knex-attacher',
      new URL('./fixtures/attacher.ts', import.meta.url).href,
    );
    assert.throws(
      () => createHere('from-lib'),
      testMatch.error({ code: 'leyyo.core.pool.attach-from-package' }),
    );
    knexes.$testReset();
    assert.throws(
      () => attachHere(SqlKnex.create('lent').configure('sqlite', FILE)),
      testMatch.error({ code: 'leyyo.core.pool.attach-from-package' }),
    );
    knexes.$testReset();
    assert.equal(SqlKnex.create('own').configure('sqlite', FILE).attach().name, 'own');
  });
});

/** A connection of `BoundedPool`, as mysql2 and oracledb give them. */
class BoundedConnection {
  readonly threadId = 42;
  isReleased = false;
  isDestroyed = false;
  readonly timeouts: unknown[] = [];
  callTimeout: number | undefined;
  readonly oracleServerVersionString = '23.4.0.0.0';

  /** Like mysql2: a statement past its `timeout` only rejects; it keeps the connection busy. */
  query(
    options: { readonly sql: string; readonly timeout?: number },
    _bindings: unknown,
    callback: (e: unknown) => void,
  ): void {
    this.timeouts.push(options.timeout);
    callback(
      Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }),
    );
  }

  release(): void {
    this.isReleased = true;
  }

  destroy(): void {
    this.isDestroyed = true;
  }

  close(_options: unknown, callback: (e: unknown) => void): void {
    this.isReleased = true;
    callback(undefined);
  }
}

/** A native pool of mysql2 and oracledb shape whose acquires answer only when told. */
class BoundedPool {
  readonly connections: BoundedConnection[] = [];
  /** When set, an acquire answers at once; otherwise it waits in `waiting`. */
  isFree = false;
  readonly waiting: ((connection: BoundedConnection) => void)[] = [];

  getConnection(
    callback?: (e: unknown, connection: BoundedConnection) => void,
  ): Promise<BoundedConnection> | undefined {
    const acquired = new Promise<BoundedConnection>((resolve) => {
      const give = (connection: BoundedConnection): void => {
        this.connections.push(connection);
        resolve(connection);
      };
      if (this.isFree) {
        give(new BoundedConnection());
      } else {
        this.waiting.push(give);
      }
    });
    if (callback === undefined) {
      return acquired;
    }
    void acquired.then((connection) => {
      callback(undefined, connection);
    });
    return undefined;
  }
}

/** A connection whose `native` is a `BoundedPool`. */
class BoundedDatabase extends SqlBase<BoundedPool, BoundedOptions> {
  /** The threads `killQuery` was asked to stop, as `SqlMysql` would. */
  readonly killed: number[] = [];

  killQuery(threadId: number): Promise<void> {
    this.killed.push(threadId);
    return Promise.resolve();
  }
  static create(tech: string, name?: string): SqlSetup<BoundedDatabase, BoundedOptions> {
    return new SqlSetup<BoundedDatabase, BoundedOptions>(
      name,
      (s, n) => new BoundedDatabase(tech, n, s),
      undefined,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: SqlSettings<BoundedOptions, BoundedOptions>,
  ) {
    super(tech, name, settings);
  }

  protected open(): Promise<BoundedPool> {
    return Promise.resolve(new BoundedPool());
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

for (const [type, client, tech] of [
  ['test-bounded-mysql', 'mysql2', 'mysql'],
  ['test-bounded-oracle', 'oracledb', 'oracle'],
] as const) {
  sqlKnexTypes.register(type, {
    client,
    isPooled: true,
    config: 'sql.test.none',
    packageName: '@test/driver',
    load: () => Promise.resolve({ create: (name: string) => BoundedDatabase.create(tech, name) }),
  });
}

describe('time limits on the pool of the connection (dsr.10.3)', () => {
  /** A knex of `type` over a `BoundedPool` with the options given. */
  const open = async (
    type: 'test-bounded-mysql' | 'test-bounded-oracle',
    options: Omit<BoundedOptions, 'file'>,
  ): Promise<{ kx: SqlKnex; pool: BoundedPool }> => {
    const kx = SqlKnex.create(type)
      .configure(type, { ...FILE, ...options })
      .attach();
    await new SqlKnexHost().resolve();
    return { kx, pool: kx.database.native as BoundedPool };
  };

  test('[sql-t128] on mysql2, a knex waits for a connection at most the acquire timeout; a late one goes back', async () => {
    const { kx, pool } = await open('test-bounded-mysql', { pool: { acquireTimeoutMs: 50 } });
    const error = await testTool.rejectionOf(kx.native.raw('select 1'));
    assert.ok(error instanceof SqlTimeoutError);
    testMatch.like(error.params, { op: 'acquire', acquireTimeoutMs: 50 });
    const late = new BoundedConnection();
    pool.waiting[0]?.(late);
    await testTool.settle(10);
    assert.equal(late.isReleased, true);
  });

  test('[sql-t129] on mysql2, a statement gets the statement timeout; one that timed out ends its connection', async () => {
    const { kx, pool } = await open('test-bounded-mysql', { statementTimeoutMs: 1234 });
    pool.isFree = true;
    await assert.rejects(kx.native.raw('select sleep(10)'));
    const [connection] = pool.connections;
    testMatch.same(connection?.timeouts, [1234]);
    assert.equal(connection?.isDestroyed, true);
    assert.equal(connection.isReleased, false);
  });

  test('[sql-t130] on oracledb, each connection gets the statement timeout as its callTimeout', async () => {
    const { kx, pool } = await open('test-bounded-oracle', { statementTimeoutMs: 4321 });
    pool.isFree = true;
    const client = kx.native.client as { acquireConnection(): Promise<BoundedConnection> };
    const connection = await client.acquireConnection();
    assert.equal(connection.callTimeout, 4321);
    assert.equal(pool.connections[0], connection);
  });

  test('[sql-t131] on mysql2, a statement that timed out is stopped on the server with killQuery of the connection', async () => {
    const { kx, pool } = await open('test-bounded-mysql', { statementTimeoutMs: 1234 });
    pool.isFree = true;
    await assert.rejects(kx.native.raw('select sleep(10)'));
    testMatch.same((kx.database as BoundedDatabase).killed, [42]);
  });
});

describe('connections opened on their first use', () => {
  test('[sql-t307] a knex sharing a connection left for its first use opens it at its start, through the connection; eager does not keep them apart', async () => {
    config.load({ sources: [testTool.source()] });
    const main = SqlSqlite.create()
      .configure({ ...FILE, eager: false })
      .attach();
    const kx = SqlKnex.create().configure('sqlite', FILE).attach();
    const host = new SqlHost();
    await host.connect();
    try {
      assert.equal(main.isConnected, false);
      assert.equal(connections.find('sql', 'main')?.isIdle, true);
      await new SqlKnexHost().resolve();
      assert.equal(kx.isOwned, false);
      assert.equal(kx.database, main);
      assert.equal(main.isConnected, true);
      // Opened through `connections`: its state and health check are the connection's own.
      assert.equal(connections.find('sql', 'main')?.isIdle, false);
      testMatch.same(await kx.native.raw('SELECT 1 AS one'), [{ one: 1 }]);
    } finally {
      await host.close();
      connections.$testReset();
    }
  });
});

describe('an optional connection down at start', () => {
  test('[sql-t319] a knex sharing it does not stop the start, fails with SqlUnavailableError while it is down and works once it is back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [testTool.source()] });
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-knex-'));
    // SQLite cannot open a file in a folder that does not exist: down until the folder is made.
    const file = join(dir, 'later', 'knex.db');
    const main = SqlSqlite.create().configure({ file }).optional().attach();
    const kx = SqlKnex.create().configure('sqlite', { file }).attach();
    const host = new SqlHost();
    try {
      await host.connect();
      await new SqlKnexHost().resolve();
      assert.equal(kx.database, main);
      assert.equal(connections.find('sql', 'main')?.isUp, false);
      assert.throws(() => kx.native, SqlUnavailableError);
      mkdirSync(join(dir, 'later'));
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(connections.find('sql', 'main')?.isUp, true);
      vi.useRealTimers();
      testMatch.same(await kx.native.raw('SELECT 1 AS one'), [{ one: 1 }]);
    } finally {
      vi.useRealTimers();
      await host.close();
      connections.$testReset();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** What the application's bootstrap hook of a test does; set by the test before the start. */
const lateSteps: { bootstrap: () => Promise<void> | void } = { bootstrap: () => undefined };

/** An application class whose bootstrap hook runs after `SqlKnexHost` resolved the knexes. */
@Injectable()
class LateSetup {
  @OnBootstrap({ after: [SqlKnexHost] })
  async attach(): Promise<void> {
    await lateSteps.bootstrap();
  }
}

describe('knexes attached after the host resolved (record-39)', () => {
  test('[sql-t455] a knex attached in a bootstrap hook after the host shares a connection attached before it (at start or late); one that cannot resolve fails the start, and is logged as an error while the application runs', async () => {
    config.load({ sources: [testTool.source({}, 'env')] });
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-knex-late-'));
    const fileOf = (name: string): { file: string } => ({ file: join(dir, `${name}.db`) });
    try {
      const early = SqlSqlite.create('early').configure(fileOf('early')).attach();
      let onEarly: SqlKnex | undefined;
      let onLate: SqlKnex | undefined;
      let late: SqlSqlite | undefined;
      lateSteps.bootstrap = () => {
        onEarly = SqlKnex.create('on-early').configure('sqlite', fileOf('early')).attach();
        late = SqlSqlite.create('late').configure(fileOf('late')).attach();
        onLate = SqlKnex.create('on-late').configure('sqlite', fileOf('late')).attach();
      };
      const lifecycle = testTool.lifecycle([SqlHost, SqlKnexHost, LateSetup]);
      await lifecycle.start();
      const lines = logger.$testCapture();
      try {
        assert.equal(onEarly?.database, early);
        assert.ok(onLate !== undefined);
        assert.equal(onLate.database, late);
        assert.equal(onLate.isOwned, false);
        testMatch.same(await onLate.native.raw('SELECT 1 AS one'), [{ one: 1 }]);
        // While the application runs there is no start to fail: the error is logged.
        SqlSqlite.create('twin').configure(fileOf('late')).attach();
        const broken = SqlKnex.create('broken').configure('sqlite', fileOf('late')).attach();
        await testTool.until(() =>
          lines.some(
            (line) =>
              line.message === 'An item of a layer attached after the start failed to resolve',
          ),
        );
        assert.equal(
          await testTool.rejectionCodeOf(() => broken.database),
          'leyyo.sql.knex.not-resolved',
        );
      } finally {
        await lifecycle.stop();
      }
      // During the start a late knex that cannot resolve stops it, as one attached in time does.
      connections.$testReset();
      knexes.$testReset();
      sqls.$testReset();
      SqlSqlite.create('one').configure(fileOf('same')).attach();
      SqlSqlite.create('two').configure(fileOf('same')).attach();
      lateSteps.bootstrap = () => {
        SqlKnex.create().configure('sqlite', fileOf('same')).attach();
      };
      const failing = testTool.lifecycle([SqlHost, SqlKnexHost, LateSetup]);
      assert.equal(
        await testTool.rejectionCodeOf(() => failing.start()),
        'leyyo.sql.ambiguous-share',
      );
      assert.equal(failing.state, 'failed');
    } finally {
      connections.$testReset();
      config.$testReset();
      await testResets.$testRun();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
