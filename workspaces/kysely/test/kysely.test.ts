import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Injectable, logger } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlRaisedError, sqls } from '@leyyo/sql';
import {
  InjectKysely,
  kyselies,
  SqlKysely,
  SqlKyselyHost,
  kysely,
  sqlKyselyTypes,
  type SqlKyselyType,
} from '@leyyo/sql-kysely';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';

/** The tables of the tests. */
interface Database {
  kysely_note: { id: number; title: string };
}

afterEach(() => {
  kyselies.$testReset();
  sqls.$testReset();
});

describe('[2.1] setup and the pool', () => {
  test('[2.1.1] attaches an instance by name, main by default', () => {
    const main = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    const other = SqlKysely.create('other').configure('sqlite', { file: ':memory:' }).attach();
    assert.equal(kyselies.get(), main);
    assert.equal(kyselies.get('other'), other);
    assert.equal(main.type, 'sqlite');
    testMatch.same(sqlKyselyTypes.list(), ['postgres', 'mysql', 'sqlite']);
  });

  test('[2.1.2] refuses an unknown type, a missing configure and a repeated option', async () => {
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
      'leyyo.sql.kysely.repeated-option',
    );
  });

  test('[2.1.3] the connection is known only after bootstrap; a setup left without attach() is attached then', async () => {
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

  test('[2.1.4] @InjectKysely reads the pool on every access', () => {
    @Injectable()
    class Notes {
      @InjectKysely('notes') accessor kx!: SqlKysely<Database>;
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

describe('[2.2] SQLite', () => {
  test('[2.2.1] runs on a database of its own and closes it', async () => {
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

  test('[2.2.2] shares an attached database with the same parameters and leaves it open', async () => {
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

  test('[2.2.3] a database of its own has a name of its own, never an attached one', async () => {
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

  test('[2.2.4] a database that fails to close is logged; the others still close', async () => {
    const one = SqlKysely.create('one').configure('sqlite', { file: ':memory:' }).attach();
    const two = SqlKysely.create('two').configure('sqlite', { file: ':memory:' }).attach();
    const host = new SqlKyselyHost();
    await host.resolve();
    const broken = new SqlRaisedError({ database: 'kysely-one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const error = vi.fn();
    vi.spyOn(logger, 'named').mockReturnValue({ error } as unknown as ReturnType<
      typeof logger.named
    >);
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.isOwned, true);
    await assert.rejects(two.database.ping());
    testMatch.same(
      error.mock.calls,
      testMatch.someOf([
        [
          'A connection of a kysely failed to close',
          broken,
          {
            kysely: 'one',
          },
        ],
      ]),
    );
    await one.close();
  });

  test('[2.2.5] a rolled-back transaction never takes a write of the shared connection with it', async () => {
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

  test('[2.2.6] a transaction of the driver and one of Kysely on the shared connection both commit', async () => {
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

describe.skipIf(env['SQL_POSTGRES_HOST'] === undefined)('[2.3] PostgreSQL server', () => {
  test('[2.3.1] shares an attached pool and never ends it', async () => {
    const options = server('SQL_POSTGRES');
    await shared(() => SqlPostgres.create().configure(options).attach(), 'postgres', options);
  });

  test('[2.3.2] a Kysely transaction whose session is ended fails; the process lives on', async () => {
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

describe.skipIf(env['SQL_MYSQL_HOST'] === undefined)('[2.4] MySQL server', () => {
  test('[2.4.1] shares an attached pool and never ends it', async () => {
    const options = server('SQL_MYSQL');
    await shared(() => SqlMysql.create().configure(options).attach(), 'mysql', options);
  });
});

describe('[2.5] configure and named', () => {
  test('[2.5.1] the static configure and named start a setup that is attached at the start', async () => {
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
