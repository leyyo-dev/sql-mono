import { afterEach, describe, expect, it, vi } from 'vitest';
import { Injectable, logger, type DeveloperError } from '@leyyo/core';
import { SqlRaisedError, sqls } from '@leyyo/sql';
import {
  InjectKysely,
  kyselies,
  SqlKysely,
  SqlKyselyHost,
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

/** The key of a developer error, or `undefined` for anything else. */
async function codeOf(call: () => unknown): Promise<string | undefined> {
  try {
    await call();
  } catch (e) {
    return (e as DeveloperError).code;
  }
  return undefined;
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
    expect(await codeOf(() => SqlKysely.create().configure('nope' as SqlKyselyType))).toBe(
      'leyyo.sql.kysely.unknown-type',
    );
    kyselies.$testReset();
    expect(await codeOf(() => SqlKysely.create().attach())).toBe(
      'leyyo.sql.kysely.missing-options',
    );
    kyselies.$testReset();
    const setup = SqlKysely.create().native({});
    expect(await codeOf(() => setup.native({}))).toBe('leyyo.sql.kysely.repeated-option');
  });

  it('[2.1.3] the connection is known only after bootstrap; a setup left without attach() is attached then', async () => {
    const item = SqlKysely.create().configure('sqlite', { file: ':memory:' }).attach();
    expect(await codeOf(() => item.native)).toBe('leyyo.sql.kysely.not-resolved');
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
});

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
