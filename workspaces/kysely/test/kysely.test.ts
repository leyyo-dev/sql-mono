import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, connections, Injectable, Logger, OnBootstrap, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlHost,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import {
  InjectKysely,
  kyselies,
  SqlKysely,
  SqlKyselyHost,
  sqlKyselyTypes,
  type SqlKyselyType,
} from '@leyyo/sql-kysely';
import { kysely } from '@leyyo/sql-kysely/sdk';
import { SqlMysql } from '@leyyo/sql-mysql';
import { mysql } from '@leyyo/sql-mysql/sdk';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { pg } from '@leyyo/sql-postgres/sdk';
import type { PostgresPool, PostgresPoolClient } from 'kysely';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { vitestKit } from '@leyyo/test/vitest';

/** The tables of the tests. */
interface Database {
  kysely_note: { id: number; title: string };
}

afterEach(() => {
  vi.restoreAllMocks();
  kyselies.$testReset();
  sqls.$testReset();
});

describe('setup and the pool', () => {
  test('[sql-t134] attaches an instance by name, main by default', () => {
    const main = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    const other = SqlKysely.create('other').configure('sqlite', { file: ':memory:' }).attach();
    assert.equal(kyselies.get(), main);
    assert.equal(kyselies.get('other'), other);
    assert.equal(main.type, 'sqlite');
    testMatch.same(sqlKyselyTypes.list(), ['postgres', 'mysql', 'sqlite']);
  });

  test('[sql-t135] refuses an unknown type, a missing configure and a repeated option', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(() => SqlKysely.create().configure('nope' as SqlKyselyType)),
      'leyyo.sql.kysely.unknown-type',
    );
    kyselies.$testReset();
    assert.equal(
      await testTool.rejectionCodeOf(() => SqlKysely.create().attach()),
      'leyyo.sql.kysely.missing-options',
    );
    kyselies.$testReset();
    const setup = SqlKysely.create().native({});
    assert.equal(
      await testTool.rejectionCodeOf(() => setup.native({})),
      'leyyo.core.setup.repeated-option',
    );
  });

  test('[sql-t136] the connection is known only after bootstrap; a setup left without attach() is attached then', async () => {
    const item = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    assert.equal(
      await testTool.rejectionCodeOf(() => item.native),
      'leyyo.sql.kysely.not-resolved',
    );
    kyselies.$testReset();
    SqlKysely.create().configure('sqlite', { file: ':memory:' });
    await new SqlKyselyHost().resolve();
    assert.equal(kyselies.get().name, 'main');
  });

  test('[sql-t137] @InjectKysely reads the pool on every access', () => {
    @Injectable()
    class Notes {
      @InjectKysely('notes')
      accessor kx!: SqlKysely<Database>;
    }
    const notes = new Notes();
    const item = SqlKysely.create('notes').configure('sqlite', { file: ':memory:' }).attach();
    assert.equal(notes.kx, item);
  });
});

/** Creates the table, writes and reads notes, and drops it; returns the titles read back. */
async function roundTrip(item: SqlKysely<Database>): Promise<string[]> {
  const db = item.native;
  await db.schema.dropTable('kysely_note').ifExists().execute();
  await db.schema
    .createTable('kysely_note')
    .addColumn('id', 'integer', (c) => c.primaryKey())
    .addColumn('title', 'text', (c) => c.notNull())
    .execute();
  await db
    .insertInto('kysely_note')
    .values([
      { id: 1, title: 'one' },
      { id: 2, title: 'two' },
    ])
    .execute();
  await db.updateTable('kysely_note').set({ title: 'TWO' }).where('id', '=', 2).execute();
  const rows = await db.selectFrom('kysely_note').select(['title']).orderBy('id').execute();
  await db.schema.dropTable('kysely_note').execute();
  return rows.map((r) => r.title);
}

describe('SQLite', () => {
  test('[sql-t138] runs on a database of its own and closes it', async () => {
    const item = SqlKysely.create()
      .configure('sqlite', { file: ':memory:' })
      .attach() as SqlKysely<Database>;
    const host = new SqlKyselyHost();
    await host.resolve();
    assert.equal(item.isOwned, true);
    testMatch.same(await roundTrip(item), ['one', 'TWO']);
    const database = item.database;
    await host.close();
    await assert.rejects(database.ping());
  });

  test('[sql-t139] shares an attached database with the same parameters and leaves it open', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await database.connect();
    try {
      const item = SqlKysely.create()
        .configure('sqlite', { file: ':memory:' })
        .attach() as SqlKysely<Database>;
      const host = new SqlKyselyHost();
      await host.resolve();
      assert.equal(item.isOwned, false);
      assert.equal(item.database, database);
      testMatch.same(await roundTrip(item), ['one', 'TWO']);
      await host.close();
      await assert.doesNotReject(database.ping());
    } finally {
      await database.close();
    }
  });

  test('[sql-t140] a database of its own has a name of its own, never an attached one', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    const item = SqlKysely.create()
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach() as SqlKysely<Database>;
    const host = new SqlKyselyHost();
    await host.resolve();
    assert.equal(item.isOwned, true);
    assert.equal(item.database.name, 'kysely-main');
    assert.equal(database.name, 'main');
    await host.close();
  });

  test('[sql-t141] a database that fails to close is logged; the others still close', async () => {
    const one = SqlKysely.create('one').configure('sqlite', { file: ':memory:' }).attach();
    const two = SqlKysely.create('two').configure('sqlite', { file: ':memory:' }).attach();
    const host = new SqlKyselyHost();
    await host.resolve();
    const broken = new SqlRaisedError({ connection: 'kysely-one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.isOwned, true);
    await assert.rejects(two.database.ping());
    testMatch.same(
      warn.mock.calls,
      testMatch.someOf([
        [
          'A connection of a layer failed to close',
          broken,
          {
            layer: 'kysely',
            kysely: 'one',
          },
        ],
      ]),
    );
    await one.close();
  });

  test('[sql-t142] a rolled-back transaction never takes a write of the shared connection with it', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await database.connect();
    try {
      await database.execute('CREATE TABLE kysely_note (id INTEGER PRIMARY KEY, title TEXT)');
      const item = SqlKysely.create()
        .configure('sqlite', { file: ':memory:' })
        .attach() as SqlKysely<Database>;
      await new SqlKyselyHost().resolve();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const done = item.native.transaction().execute(async (trx) => {
        await trx.insertInto('kysely_note').values({ id: 1, title: 'tx' }).execute();
        await gate;
        throw new Error('roll back');
      });
      await tick();
      // Another request writes while the transaction is open: it waits for the transaction.
      const other = database.execute('INSERT INTO kysely_note (id, title) VALUES (2, ?)', [
        'other',
      ]);
      await tick();
      open();
      await assert.rejects(done, { message: /roll back/ });
      await other;
      const { rows } = await database.execute<{ id: number }>('SELECT id FROM kysely_note');
      testMatch.same(
        rows.map((r) => r.id),
        [2],
      );
    } finally {
      await database.close();
    }
  });

  test('[sql-t368] destroying Kysely keeps a shared SQLite transaction isolated until rollback', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await database.connect();
    await database.execute('CREATE TABLE kysely_note (id INTEGER PRIMARY KEY, title TEXT)');
    const item = SqlKysely.create()
      .configure('sqlite', { file: ':memory:' })
      .attach() as SqlKysely<Database>;
    await new SqlKyselyHost().resolve();
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const native = item.native;
    // The statements in the order they reach the one SQLite database.
    const prepared: string[] = [];
    const prepare = database.native.prepare.bind(database.native);
    vi.spyOn(database.native, 'prepare').mockImplementation((sql: string) => {
      prepared.push(sql.trim().toLowerCase());
      return prepare(sql);
    });
    const transaction = native.transaction().execute(async (trx) => {
      await trx.insertInto('kysely_note').values({ id: 1, title: 'tx' }).execute();
      started.resolve(undefined);
      await gate.promise;
      throw new Error('roll back');
    });
    const rolledBack = assert.rejects(transaction, /roll back/);
    let late: Promise<unknown> | undefined;
    let outside: Promise<unknown> | undefined;
    try {
      await started.promise;
      const acquiring = vi.spyOn(native.getExecutor(), 'provideConnection');
      late = native
        .insertInto('kysely_note')
        .values({ id: 3, title: 'late' })
        .execute()
        .catch((e: unknown) => e);
      // The late insert waits for the one connection, behind the transaction, before Kysely is
      // destroyed.
      await vi.waitFor(() => {
        assert.equal(acquiring.mock.calls.length, 1);
      });
      await item.close();
      outside = database.execute('INSERT INTO kysely_note VALUES (2, ?) ', ['outside']);
      gate.resolve(undefined);
      await rolledBack;
      assert.ok((await late) instanceof SqlUnavailableError);
      await outside;
      // The outside write ran only after the transaction rolled back.
      const rollback = prepared.indexOf('rollback');
      const write = prepared.findIndex((sql) =>
        sql.startsWith('insert into kysely_note values (2'),
      );
      assert.ok(rollback >= 0 && write > rollback, prepared.join(' | '));
      const { rows } = await database.execute<{ id: number }>('SELECT id FROM kysely_note');
      assert.deepEqual(
        rows.map((row) => row.id),
        [2],
      );
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled([rolledBack, late, outside]);
      await database.close();
    }
  });

  test('[sql-t143] a transaction of the driver and one of Kysely on the shared connection both commit', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await database.connect();
    try {
      await database.execute('CREATE TABLE kysely_note (id INTEGER PRIMARY KEY, title TEXT)');
      const item = SqlKysely.create()
        .configure('sqlite', { file: ':memory:' })
        .attach() as SqlKysely<Database>;
      await new SqlKyselyHost().resolve();
      const driver = database.transaction(async (tx) => {
        await tx.execute('INSERT INTO kysely_note (id, title) VALUES (1, ?)', ['driver']);
        await tick();
      });
      const layer = item.native.transaction().execute(async (trx) => {
        await trx.insertInto('kysely_note').values({ id: 2, title: 'kysely' }).execute();
        await tick();
      });
      await Promise.all([driver, layer]);
      const { rows } = await database.execute<{ id: number }>('SELECT id FROM kysely_note');
      testMatch.same(
        rows.map((r) => r.id),
        [1, 2],
      );
    } finally {
      await database.close();
    }
  });
});

/** Lets the other waiting work run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

const env = process.env;

/** A server test: shares an attached connection, runs the round trip, leaves it open. */
async function shared(
  attach: () => { connect(): Promise<void>; close(): Promise<void>; ping(): Promise<void> },
  type: SqlKyselyType,
  options: object,
): Promise<void> {
  const database = attach();
  await database.connect();
  try {
    const item = SqlKysely.create()
      .configure(type, options as never)
      .attach() as SqlKysely<Database>;
    const host = new SqlKyselyHost();
    await host.resolve();
    assert.equal(item.isOwned, false);
    testMatch.same(await roundTrip(item), ['one', 'TWO']);
    await host.close();
    await assert.doesNotReject(database.ping());
  } finally {
    await database.close();
  }
}

// Each runs against a real server when its SQL_{DRIVER}_HOST is set; skipped otherwise.
const server = (prefix: string) => ({
  host: env[`${prefix}_HOST`] ?? '',
  port: Number(env[`${prefix}_PORT`]),
  database: env[`${prefix}_DATABASE`] ?? '',
  user: env[`${prefix}_USER`] ?? '',
  password: env[`${prefix}_PASSWORD`],
});

test('[sql-t411] Kysely close rejects pending PostgreSQL work and returns its late checkout unused', async () => {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<PostgresPoolClient>();
  const query = vi.fn(() => Promise.resolve({ rows: [], command: 'SELECT', rowCount: 0 }));
  const release = vi.fn();
  // The overloads of pg's query take no mock; the test only counts its calls.
  const client = { query, release } as unknown as PostgresPoolClient;
  const poolApi: Pick<PostgresPool, 'connect'> = pg.Pool.prototype;
  const connect = vi
    .spyOn(poolApi, 'connect')
    .mockResolvedValueOnce(client)
    .mockImplementation(() => {
      started.resolve(undefined);
      return gate.promise;
    });
  const options = { host: '127.0.0.1', database: 'x', user: 'x' };
  const database = SqlPostgres.create().configure(options).attach();
  let pending: Promise<unknown> | undefined;
  try {
    await database.connect();
    const item = SqlKysely.create().configure('postgres', options).attach() as SqlKysely<Database>;
    await new SqlKyselyHost().resolve();
    query.mockClear();
    release.mockClear();
    pending = testTool.rejectionOf(item.native.selectFrom('kysely_note').selectAll().execute());
    await started.promise;
    await item.close();
    let outcome: unknown;
    void pending.then((error) => {
      outcome = error;
    });
    await vi.waitFor(
      () => {
        assert.ok(outcome instanceof SqlUnavailableError);
      },
      { timeout: 500 },
    );
    gate.resolve(client);
    await vi.waitFor(() => {
      assert.deepEqual(release.mock.calls, [[]]);
    });
    assert.equal(query.mock.calls.length, 0);
    assert.equal(database.isConnected, true);
  } finally {
    gate.resolve(client);
    await pending;
    await database.close();
    connect.mockRestore();
  }
});

describe.skipIf(env['SQL_POSTGRES_HOST'] === undefined)('PostgreSQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-kysely',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  test('[sql-t144] shares an attached pool and never ends it', async () => {
    const options = server('SQL_POSTGRES');
    await shared(() => SqlPostgres.create().configure(options).attach(), 'postgres', options);
  });

  test('[sql-t145] a Kysely transaction whose session is ended fails; the process lives on', async () => {
    const options = server('SQL_POSTGRES');
    const database = SqlPostgres.create().configure(options).attach();
    await database.connect();
    try {
      const item = SqlKysely.create()
        .configure('postgres', options)
        .attach() as SqlKysely<Database>;
      const host = new SqlKyselyHost();
      await host.resolve();
      const { sql } = kysely;
      const done = item.native.transaction().execute(async (trx) => {
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx);
        await database.execute('SELECT pg_terminate_backend($1)', [rows[0]?.pid ?? 0]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await sql`SELECT 1`.execute(trx);
      });
      await assert.rejects(done);
      await host.close();
      await assert.doesNotReject(database.ping());
    } finally {
      await database.close();
    }
  });
});

describe.skipIf(env['SQL_MYSQL_HOST'] === undefined)('MySQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-kysely',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  test('[sql-t146] shares an attached pool and never ends it', async () => {
    const options = server('SQL_MYSQL');
    await shared(() => SqlMysql.create().configure(options).attach(), 'mysql', options);
  });
});

describe('configure and named', () => {
  test('[sql-t346] applications take kysely from the /sdk entry: it is the library itself', async () => {
    const library = await import('kysely');
    assert.equal(kysely.Kysely, library.Kysely);
    assert.equal(kysely.sql, library.sql);
    assert.equal('kysely' in (await import('@leyyo/sql-kysely')), false, 'not in the main entry');
  });

  test('[sql-t147] the static configure and named start a setup that is attached at the start', async () => {
    SqlKysely.configure('sqlite', { file: ':memory:' });
    SqlKysely.named('cache').configure('sqlite', { file: ':memory:' });
    await new SqlKyselyHost().resolve();
    testMatch.same(
      kyselies.list().map((i) => i.name),
      ['main', 'cache'],
    );
    await new SqlKyselyHost().close();
  });
});

describe('time limits on a MySQL pool (dsr.10.3)', () => {
  /** A connection of the fake pool; like mysql2, a statement past its `timeout` only rejects. */
  class FakeConnection {
    readonly config = {};
    readonly threadId = 1;
    isReleased = false;
    isDestroyed = false;
    readonly timeouts: unknown[] = [];

    query(
      options: string | { readonly sql: string; readonly timeout?: number },
      _parameters: unknown,
      callback?: (e: unknown, result?: unknown) => void,
    ): void {
      this.timeouts.push(typeof options === 'string' ? undefined : options.timeout);
      callback?.(
        Object.assign(new Error('Query inactivity timeout'), {
          code: 'PROTOCOL_SEQUENCE_TIMEOUT',
        }),
      );
    }

    connect(): void {
      // Pool connections are connected already.
    }

    release(): void {
      this.isReleased = true;
    }

    destroy(): void {
      this.isDestroyed = true;
    }
  }

  /** A fake mysql2 promise pool whose callback pool answers only when told (`isFree`). */
  const fakePool = (): {
    promisePool: unknown;
    connections: FakeConnection[];
    waiting: ((connection: FakeConnection) => void)[];
    free: () => void;
  } => {
    const connections: FakeConnection[] = [];
    const waiting: ((connection: FakeConnection) => void)[] = [];
    const state = { isFree: false };
    const pool = {
      getConnection: (callback: (e: unknown, connection: FakeConnection) => void): void => {
        const give = (connection: FakeConnection): void => {
          connections.push(connection);
          callback(null, connection);
        };
        if (state.isFree) {
          give(new FakeConnection());
        } else {
          waiting.push(give);
        }
      },
    };
    const promisePool = {
      pool,
      getConnection: () =>
        Promise.resolve({
          query: () => Promise.resolve([[], []]),
          release: () => undefined,
        }),
      end: () => Promise.resolve(),
      on: () => undefined,
    };
    return {
      promisePool,
      connections,
      waiting,
      free: () => {
        state.isFree = true;
      },
    };
  };

  const OPTIONS: SqlServerOptions = { host: 'fake', database: 'x', user: 'x' };

  /** A Kysely on an attached MySQL connection over the fake pool. */
  const open = async (
    more: Partial<SqlServerOptions>,
  ): Promise<{ item: SqlKysely<Database>; fake: ReturnType<typeof fakePool> }> => {
    const fake = fakePool();
    vi.spyOn(mysql, 'createPool').mockReturnValue(
      fake.promisePool as ReturnType<typeof mysql.createPool>,
    );
    const options = { ...OPTIONS, ...more };
    await SqlMysql.create().configure(options).attach().connect();
    const item = SqlKysely.create().configure('mysql', options).attach() as SqlKysely<Database>;
    await new SqlKyselyHost().resolve();
    return { item, fake };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('[sql-t148] a statement waits for a connection at most the acquire timeout; a late one goes back', async () => {
    const { item, fake } = await open({ pool: { acquireTimeoutMs: 50 } });
    const error = await testTool.rejectionOf(
      item.native.selectFrom('kysely_note').selectAll().execute(),
    );
    assert.ok(error instanceof SqlTimeoutError);
    testMatch.like(error.params, { op: 'acquire', acquireTimeoutMs: 50 });
    const late = new FakeConnection();
    fake.waiting[0]?.(late);
    await testTool.settle(10);
    assert.equal(late.isReleased, true);
  });

  test('[sql-t371] Kysely close rejects pending MySQL work and returns its late checkout unused', async () => {
    const { item, fake } = await open({ pool: { acquireTimeoutMs: 0 } });
    const pending = testTool.rejectionOf(
      item.native.selectFrom('kysely_note').selectAll().execute(),
    );
    const late = new FakeConnection();
    try {
      await vi.waitFor(() => {
        assert.equal(fake.waiting.length, 1);
      });
      await item.close();
      let outcome: unknown;
      void pending.then((error) => {
        outcome = error;
      });
      await vi.waitFor(
        () => {
          assert.ok(outcome instanceof SqlUnavailableError);
        },
        { timeout: 500 },
      );
      fake.waiting.shift()?.(late);
      await vi.waitFor(() => {
        assert.equal(late.isReleased, true);
      });
      assert.deepEqual(late.timeouts, []);
      assert.equal(item.database.isConnected, true);
    } finally {
      fake.waiting.shift()?.(late);
      await pending;
      await item.database.close();
    }
  });

  test('[sql-t149] a statement gets the statement timeout; one that timed out ends its connection', async () => {
    const { item, fake } = await open({ statementTimeoutMs: 1234 });
    fake.free();
    await assert.rejects(item.native.selectFrom('kysely_note').selectAll().execute());
    const [connection] = fake.connections;
    testMatch.same(connection?.timeouts, [1234]);
    assert.equal(connection?.isDestroyed, true);
  });

  test('[sql-t150] a statement that timed out is stopped on the server with killQuery of the connection', async () => {
    const killQuery = vi.spyOn(SqlMysql.prototype, 'killQuery').mockResolvedValue(undefined);
    const { item, fake } = await open({ statementTimeoutMs: 1234 });
    fake.free();
    await assert.rejects(item.native.selectFrom('kysely_note').selectAll().execute());
    assert.equal(killQuery.mock.calls[0]?.[0], 1);
    assert.equal(killQuery.mock.calls.length, 1);
  });
});

describe('an optional connection down at start', () => {
  test('[sql-t320] a Kysely instance sharing it does not stop the start, fails with SqlUnavailableError while it is down and works once it is back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [testTool.source()] });
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-kysely-'));
    // SQLite cannot open a file in a folder that does not exist: down until the folder is made.
    const file = join(dir, 'later', 'kysely.db');
    const main = SqlSqlite.create().configure({ file }).optional().attach();
    const item = SqlKysely.create().configure('sqlite', { file }).attach();
    const host = new SqlHost();
    try {
      await host.connect();
      await new SqlKyselyHost().resolve();
      assert.equal(item.database, main);
      assert.throws(() => item.native, SqlUnavailableError);
      mkdirSync(join(dir, 'later'));
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(connections.find('sql', 'main')?.isUp, true);
      vi.useRealTimers();
      const { sql } = kysely;
      const { rows } = await sql<{ one: number }>`SELECT 1 AS one`.execute(item.native);
      testMatch.same(rows, [{ one: 1 }]);
    } finally {
      vi.useRealTimers();
      await new SqlKyselyHost().close();
      await host.close();
      connections.$testReset();
      config.$testReset();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** What the application's bootstrap hook of a test does; set by the test before the start. */
const lateSteps: { bootstrap: () => Promise<void> | void } = { bootstrap: () => undefined };

/** An application class whose bootstrap hook runs after `SqlKyselyHost` resolved the instances. */
@Injectable()
class LateSetup {
  @OnBootstrap({ after: [SqlKyselyHost] })
  async attach(): Promise<void> {
    await lateSteps.bootstrap();
  }
}

describe('instances attached after the host resolved (record-39)', () => {
  test('[sql-t454] a Kysely instance attached in a bootstrap hook after the host shares a connection opened at start, one attached late before it and one attached right after it; alone it opens its own; all work once the start is over', async () => {
    config.load({ sources: [testTool.source({}, 'env')] });
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-kysely-late-'));
    const fileOf = (name: string): { file: string } => ({ file: join(dir, `${name}.db`) });
    const early = SqlSqlite.create('early').configure(fileOf('early')).attach();
    const items: Record<string, SqlKysely> = {};
    const sources: Record<string, SqlSqlite> = {};
    lateSteps.bootstrap = () => {
      // 1. The source was opened by the start.
      items['early'] = SqlKysely.create('on-early').configure('sqlite', fileOf('early')).attach();
      // 2. The source arrives late, before the instance.
      sources['before'] = SqlSqlite.create('before').configure(fileOf('before')).attach();
      items['before'] = SqlKysely.create('on-before')
        .configure('sqlite', fileOf('before'))
        .attach();
      // 3. The instance first, its source right after it in the same run of code.
      items['after'] = SqlKysely.create('on-after').configure('sqlite', fileOf('after')).attach();
      sources['after'] = SqlSqlite.create('after').configure(fileOf('after')).attach();
      // 4. No attached source of its parameters.
      items['own'] = SqlKysely.create('on-own').configure('sqlite', fileOf('own')).attach();
    };
    const lifecycle = testTool.lifecycle([SqlHost, SqlKyselyHost, LateSetup]);
    try {
      await lifecycle.start();
      assert.equal(items['early']?.database, early);
      assert.equal(items['before']?.database, sources['before']);
      assert.equal(items['after']?.database, sources['after']);
      testMatch.same(
        [items['early'].isOwned, items['before']?.isOwned, items['after']?.isOwned],
        [false, false, false],
      );
      // Opened through `connections`, as a shared one is at bootstrap.
      assert.equal(connections.find('sql', 'before')?.isIdle, false);
      assert.equal(items['own']?.isOwned, true);
      assert.equal(items['own'].database.name, 'kysely-on-own');
      const { sql } = kysely;
      for (const item of Object.values(items)) {
        const { rows } = await sql<{ one: number }>`SELECT 1 AS one`.execute(item.native);
        testMatch.same(rows, [{ one: 1 }]);
      }
      // While the application runs: resolved as it is attached, awaited by the caller.
      const runtime = SqlKysely.create('runtime').configure('sqlite', fileOf('early')).attach();
      await runtime.resolve();
      assert.equal(runtime.database, early);
      const owned = items['own'].database;
      await lifecycle.stop();
      // The host closes what a late instance owns; a shared one closes with its own lifecycle.
      assert.equal(owned.isConnected, false);
      assert.equal(early.isConnected, false);
      // After the shutdown nothing resolves by itself.
      const after = SqlKysely.create('stopped').configure('sqlite', fileOf('own')).attach();
      await testTool.flush();
      assert.equal(
        await testTool.rejectionCodeOf(() => after.database),
        'leyyo.sql.kysely.not-resolved',
      );
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      config.$testReset();
      await testResets.$testRun();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
