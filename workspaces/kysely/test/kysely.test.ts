import { afterEach, describe, expect, it, vi } from 'vitest';
import { Injectable, logger } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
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
  it('[2.1.1] attaches an instance by name, main by default', () => {
    const main = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    const other = SqlKysely.create('other').configure('sqlite', { file: ':memory:' }).attach();
    expect(kyselies.get()).toBe(main);
    expect(kyselies.get('other')).toBe(other);
    expect(main.type).toBe('sqlite');
    expect(sqlKyselyTypes.list()).toEqual(['postgres', 'mysql', 'sqlite']);
  });

  it('[2.1.2] refuses an unknown type, a missing configure and a repeated option', async () => {
    expect(
      await testTool.rejectionCodeOf(() => SqlKysely.create().configure('nope' as SqlKyselyType)),
    ).toBe('leyyo.sql.kysely.unknown-type');
    kyselies.$testReset();
    expect(await testTool.rejectionCodeOf(() => SqlKysely.create().attach())).toBe(
      'leyyo.sql.kysely.missing-options',
    );
    kyselies.$testReset();
    const setup = SqlKysely.create().native({});
    expect(await testTool.rejectionCodeOf(() => setup.native({}))).toBe(
      'leyyo.sql.kysely.repeated-option',
    );
  });

  it('[2.1.3] the connection is known only after bootstrap; a setup left without attach() is attached then', async () => {
    const item = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    expect(await testTool.rejectionCodeOf(() => item.native)).toBe('leyyo.sql.kysely.not-resolved');
    kyselies.$testReset();
    SqlKysely.create().configure('sqlite', { file: ':memory:' });
    await new SqlKyselyHost().resolve();
    expect(kyselies.get().name).toBe('main');
  });

  it('[2.1.4] @InjectKysely reads the pool on every access', () => {
    @Injectable()
    class Notes {
      @InjectKysely('notes') accessor kx!: SqlKysely<Database>;
    }
    const notes = new Notes();
    const item = SqlKysely.create('notes').configure('sqlite', { file: ':memory:' }).attach();
    expect(notes.kx).toBe(item);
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
  it('[2.2.1] runs on a database of its own and closes it', async () => {
    const item = SqlKysely.create()
      .configure('sqlite', { file: ':memory:' })
      .attach() as SqlKysely<Database>;
    const host = new SqlKyselyHost();
    await host.resolve();
    expect(item.isOwned).toBe(true);
    expect(await roundTrip(item)).toEqual(['one', 'TWO']);
    const database = item.database;
    await host.close();
    await expect(database.ping()).rejects.toBeDefined();
  });

  it('[2.2.2] shares an attached database with the same parameters and leaves it open', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await database.connect();
    try {
      const item = SqlKysely.create()
        .configure('sqlite', { file: ':memory:' })
        .attach() as SqlKysely<Database>;
      const host = new SqlKyselyHost();
      await host.resolve();
      expect(item.isOwned).toBe(false);
      expect(item.database).toBe(database);
      expect(await roundTrip(item)).toEqual(['one', 'TWO']);
      await host.close();
      await expect(database.ping()).resolves.toBeUndefined();
    } finally {
      await database.close();
    }
  });

  it('[2.2.3] a database of its own has a name of its own, never an attached one', async () => {
    const database = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    const item = SqlKysely.create()
      .configure('sqlite', { file: ':memory:', isReadOnly: false })
      .attach() as SqlKysely<Database>;
    const host = new SqlKyselyHost();
    await host.resolve();
    expect(item.isOwned).toBe(true);
    expect(item.database.name).toBe('kysely-main');
    expect(database.name).toBe('main');
    await host.close();
  });

  it('[2.2.4] a database that fails to close is logged; the others still close', async () => {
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
    expect(two.isOwned).toBe(true);
    await expect(two.database.ping()).rejects.toBeDefined();
    expect(error).toHaveBeenCalledWith('A connection of a kysely failed to close', broken, {
      kysely: 'one',
    });
    await one.close();
  });

  it('[2.2.5] a rolled-back transaction never takes a write of the shared connection with it', async () => {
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
      await expect(done).rejects.toThrow('roll back');
      await other;
      const { rows } = await database.execute<{ id: number }>('SELECT id FROM kysely_note');
      expect(rows.map((r) => r.id)).toEqual([2]);
    } finally {
      await database.close();
    }
  });

  it('[2.2.6] a transaction of the driver and one of Kysely on the shared connection both commit', async () => {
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
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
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
    expect(item.isOwned).toBe(false);
    expect(await roundTrip(item)).toEqual(['one', 'TWO']);
    await host.close();
    await expect(database.ping()).resolves.toBeUndefined();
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
  it('[2.3.1] shares an attached pool and never ends it', async () => {
    expect.assertions(3);
    const options = server('SQL_POSTGRES');
    await shared(() => SqlPostgres.create().configure(options).attach(), 'postgres', options);
  });

  it('[2.3.2] a Kysely transaction whose session is ended fails; the process lives on', async () => {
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
      await expect(done).rejects.toBeDefined();
      await host.close();
      await expect(database.ping()).resolves.toBeUndefined();
    } finally {
      await database.close();
    }
  });
});

describe.skipIf(env['SQL_MYSQL_HOST'] === undefined)('[2.4] MySQL server', () => {
  it('[2.4.1] shares an attached pool and never ends it', async () => {
    expect.assertions(3);
    const options = server('SQL_MYSQL');
    await shared(() => SqlMysql.create().configure(options).attach(), 'mysql', options);
  });
});

describe('[2.5] configure and named', () => {
  it('[2.5.1] the static configure and named start a setup that is attached at the start', async () => {
    SqlKysely.configure('sqlite', { file: ':memory:' });
    SqlKysely.named('cache').configure('sqlite', { file: ':memory:' });
    await new SqlKyselyHost().resolve();
    expect(kyselies.list().map((i) => i.name)).toEqual(['main', 'cache']);
    await new SqlKyselyHost().close();
  });
});
